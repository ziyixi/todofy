import { create, type DescMessage, type MessageShape } from '@ziyixi/proto/protobuf';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import {
  ObjectMetadataSchema,
  ListObjectsResponseSchema,
  ListObjectsRequestSchema,
  StatObjectRequestSchema,
  type ListObjectsRequest,
  type ListObjectsResponse,
  type ObjectMetadata,
} from '@ziyixi/proto/storage/objects/v1/objects_pb';
import { formatMatches, fromWire, toWire } from '@ziyixi/proto/wire-json';
import { canWrite, refuseWrite } from './access.ts';
import { inTime, type Dropbox } from './dropbox.ts';
import { MAX_OBJECT_BYTES, MAX_PAGE_SIZE } from './env.ts';
import { badRequest, failure, readJson } from './errors.ts';
import {
  decodeCursor,
  encodeCursor,
  LIST_CURSOR_TTL_MS,
  matchedRevision,
  objectKey,
  providerPath,
  providerRoot,
  writeMode,
} from './keys.ts';
import type { ClientRow } from './store.ts';
import type { Lane } from './write-queue.ts';

export function objectMetadata(
  value: Record<string, unknown>,
  clientNamespace: string,
  expectedKey?: string,
): ObjectMetadata {
  const path = value.path_display;
  const root = providerRoot(clientNamespace) + '/';
  if (
    (value['.tag'] !== undefined && value['.tag'] !== 'file') ||
    typeof path !== 'string' ||
    !path.toLowerCase().startsWith(root) ||
    typeof value.rev !== 'string' ||
    !formatMatches(ObjectMetadataSchema.file, 'Revision', value.rev) ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    value.size > MAX_OBJECT_BYTES ||
    typeof value.content_hash !== 'string' ||
    !formatMatches(ObjectMetadataSchema.file, 'ContentHash', value.content_hash)
  ) {
    throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  }
  const key = objectKey(path.slice(root.length));
  if (expectedKey !== undefined && key.toLowerCase() !== expectedKey.toLowerCase())
    throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  return create(ObjectMetadataSchema, {
    key,
    revision: value.rev,
    sizeBytes: value.size,
    contentHash: value.content_hash,
  });
}

function json<D extends DescMessage>(schema: D, value: MessageShape<D>): Response {
  return Response.json(toWire(schema, value), { headers: { 'cache-control': 'no-store' } });
}

/** One object's metadata in a namespace; NOT_FOUND when it is absent. The stat route's and BackupObjects' read. */
export async function statObject(clientNamespace: string, key: string, dropbox: Dropbox): Promise<ObjectMetadata> {
  return objectMetadata(
    await dropbox.json('files/get_metadata', { path: providerPath(clientNamespace, key), include_deleted: false }),
    clientNamespace,
    key,
  );
}

/** One object's metadata and content in a namespace; NOT_FOUND when it is absent. BackupObjects' read. */
export async function readObject(
  clientNamespace: string,
  key: string,
  dropbox: Dropbox,
): Promise<{ object: ObjectMetadata; body: ReadableStream<Uint8Array> }> {
  const result = await dropbox.download(providerPath(clientNamespace, key), null);
  const response = result.response;
  try {
    if (response.status !== 200 || response.body === null) throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    return {
      object: objectMetadata(result.metadata, clientNamespace, key),
      body: inTime(result) as ReadableStream<Uint8Array>,
    };
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
}

export async function stat(request: Request, client: ClientRow, dropbox: Dropbox): Promise<Response> {
  const input = fromWire(StatObjectRequestSchema, (await readJson(request)) as never, { strict: true }).message;
  return json(ObjectMetadataSchema, await statObject(client.namespace, input.key, dropbox));
}

export async function list(request: Request, client: ClientRow, dropbox: Dropbox, secret: string): Promise<Response> {
  const input = fromWire(ListObjectsRequestSchema, (await readJson(request)) as never, { strict: true }).message;
  return json(ListObjectsResponseSchema, await listObjects(client.namespace, input, dropbox, secret));
}

/** One listing page of a namespace (README "HTTP protocol"). The list route's and BackupObjects' read. */
/** A listing page: its entries, whether more follow and a cursor that is usable when they do. */
function validListing(
  answer: Record<string, unknown>,
): answer is { entries: unknown[]; has_more: boolean; cursor: string } & Record<string, unknown> {
  return (
    Array.isArray(answer.entries) &&
    typeof answer.has_more === 'boolean' &&
    typeof answer.cursor === 'string' &&
    !(answer.has_more && (answer.cursor === '' || answer.cursor.length > 4096))
  );
}

export async function listObjects(
  clientNamespace: string,
  input: Pick<ListObjectsRequest, 'prefix' | 'cursor' | 'pageSize'>,
  dropbox: Dropbox,
  secret: string,
): Promise<ListObjectsResponse> {
  const client = { namespace: clientNamespace };
  const prefix = objectKey(input.prefix, true);
  const pageSize = Math.min(input.pageSize || MAX_PAGE_SIZE, MAX_PAGE_SIZE);
  let answer: Record<string, unknown>;
  try {
    answer =
      input.cursor !== ''
        ? await dropbox.json('files/list_folder/continue', {
            cursor: await decodeCursor(secret, input.cursor, client.namespace, prefix),
          })
        : await dropbox.json('files/list_folder', {
            path:
              providerRoot(client.namespace) +
              (prefix.includes('/') ? '/' + prefix.slice(0, prefix.lastIndexOf('/')) : ''),
            recursive: true,
            include_deleted: false,
            include_non_downloadable_files: false,
            limit: pageSize,
          });
  } catch (error) {
    if (input.cursor === '' && error instanceof RpcError && error.code === Code.NOT_FOUND)
      return create(ListObjectsResponseSchema, { objects: [], nextCursor: '' });
    throw error;
  }
  if (!validListing(answer)) throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  const objects: ObjectMetadata[] = [];
  for (const entry of answer.entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    const item = entry as Record<string, unknown>;
    if (item['.tag'] === 'folder') continue;
    const object = objectMetadata(item, client.namespace);
    if (object.key.startsWith(prefix)) objects.push(object);
  }
  // Dropbox's limit is approximate. Without a page cache, an oversized page fails instead of being truncated.
  if (objects.length > pageSize) throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  const nextCursor = answer.has_more
    ? await encodeCursor(secret, {
        provider: answer.cursor,
        namespace: client.namespace,
        prefix,
        expires: Date.now() + LIST_CURSOR_TTL_MS,
      })
    : '';
  return create(ListObjectsResponseSchema, { objects, nextCursor });
}

function contentKey(request: Request): string {
  const query = new URL(request.url).searchParams;
  if (query.size !== 1 || !query.has('key')) badRequest();
  return objectKey(query.get('key') ?? '');
}

/** Refuses a range the object cannot satisfy, passing on the provider's content-range when it is well formed. */
async function rangeNotSatisfiable(response: Response): Promise<never> {
  await response.body?.cancel();
  const contentRange = response.headers.get('content-range');
  throw new RpcError(Code.OUT_OF_RANGE, 'RANGE_NOT_SATISFIABLE', 'The requested range is unavailable.', {
    httpStatus: 416,
    headers: contentRange !== null && /^bytes \*\/[0-9]+$/.test(contentRange) ? { 'content-range': contentRange } : {},
  });
}

export async function readContent(request: Request, client: ClientRow, dropbox: Dropbox): Promise<Response> {
  const key = contentKey(request);
  const path = providerPath(client.namespace, key);
  const expected = matchedRevision(request);
  const range = request.headers.get('range');
  if (range !== null && (range.length > 128 || !/^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$/.test(range))) badRequest();
  const result = await dropbox.download(path, range);
  const response = result.response;
  if (response.status === 416) await rangeNotSatisfiable(response);
  try {
    const object = objectMetadata(result.metadata, client.namespace, key);
    if (expected !== null && expected !== object.revision) throw failure(Code.ABORTED, 'REVISION_CONFLICT');
    const headers = new Headers({
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      etag: '"' + object.revision + '"',
      'x-storage-content-hash': object.contentHash,
    });
    if (response.status === 206) {
      const contentRange = response.headers.get('content-range');
      if (contentRange === null || !/^bytes [0-9]+-[0-9]+\/[0-9]+$/.test(contentRange))
        throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
      headers.set('content-range', contentRange);
    } else if (response.status !== 200) throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    const length = response.headers.get('content-length');
    if (length !== null && /^[0-9]+$/.test(length)) headers.set('content-length', length);
    if (request.method === 'HEAD') await response.body?.cancel();
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers });
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
}

/** A successful write's answer and the bytes it added to its namespace (quota.ts): a create's size, a replacement's
 * difference to the revision it replaced. */
export interface Written {
  readonly response: Response;
  readonly addedBytes: number;
}

/**
 * The size of the revision a replacement names, read before its upload so the namespace's bytes grow by the
 * difference. Another current revision, an absent object or a folder is the conflict Dropbox's revision-matched upload
 * would answer, so nothing is uploaded.
 */
async function replacedSize(dropbox: Dropbox, clientNamespace: string, key: string, expected: string): Promise<number> {
  let current: Record<string, unknown>;
  try {
    current = await dropbox.json('files/get_metadata', {
      path: providerPath(clientNamespace, key),
      include_deleted: false,
    });
  } catch (error) {
    if (error instanceof RpcError && error.reason === 'NOT_FOUND') throw failure(Code.ABORTED, 'REVISION_CONFLICT');
    throw error;
  }
  if (current['.tag'] === 'folder') throw failure(Code.ABORTED, 'REVISION_CONFLICT');
  const object = objectMetadata(current, clientNamespace, key);
  if (object.revision !== expected) throw failure(Code.ABORTED, 'REVISION_CONFLICT');
  return object.sizeBytes;
}

export async function writeContent(
  request: Request,
  client: ClientRow,
  dropbox: Dropbox,
  lane: Lane = 'queue',
): Promise<Written> {
  if (!canWrite(client)) throw failure(Code.PERMISSION_DENIED, 'READ_ONLY');
  const key = contentKey(request);
  const mode = writeMode(request);
  refuseWrite(client, key, mode['.tag'] === 'update');
  const rawLength = request.headers.get('content-length');
  if (rawLength === null) throw failure(Code.FAILED_PRECONDITION, 'UPLOAD_LENGTH_MISMATCH', 411);
  if (!/^(0|[1-9][0-9]{0,9})$/.test(rawLength)) badRequest();
  return writeObject(client, dropbox, {
    key,
    mode,
    length: Number(rawLength),
    expectedHash: request.headers.get('x-storage-content-hash'),
    body: request.body,
    lane,
  });
}

/** One write, as the PUT route reads it from its headers, or BackupObjects from its arguments. */
export interface WriteInput {
  readonly key: string;
  readonly mode: ReturnType<typeof writeMode>;
  readonly length: number;
  /** Dropbox's content hash the bytes must have; null to leave it unchecked. */
  readonly expectedHash: string | null;
  readonly body: ReadableStream<Uint8Array> | null;
  /** Whether the write waits its turn (write-queue.ts), as every one does but an application key's. */
  readonly lane?: Lane;
}

/** Streams one create-only or revision-matched write of exactly `length` bytes into the client's namespace. */
export async function writeObject(
  client: Pick<ClientRow, 'namespace' | 'access'> & { readonly update_keys?: string },
  dropbox: Dropbox,
  input: WriteInput,
): Promise<Written> {
  const { key, mode, length, expectedHash } = input;
  refuseWrite(client, key, mode['.tag'] === 'update');
  const path = providerPath(client.namespace, key);
  if (!Number.isSafeInteger(length) || length < 0) badRequest();
  if (length > MAX_OBJECT_BYTES) throw failure(Code.RESOURCE_EXHAUSTED, 'UPLOAD_TOO_LARGE', 413);
  if (expectedHash !== null && !formatMatches(ObjectMetadataSchema.file, 'ContentHash', expectedHash)) badRequest();
  if (input.body === null && length !== 0) throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
  const replaced = mode['.tag'] === 'update' ? await replacedSize(dropbox, client.namespace, key, mode.update) : 0;
  const stream = new FixedLengthStream(length);
  let received = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > length || received > MAX_OBJECT_BYTES)
        throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
      controller.enqueue(chunk);
    },
    flush() {
      if (received !== length) throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
    },
  });
  const body =
    input.body ??
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  const pumpingController = new AbortController();
  const pumping = body.pipeThrough(limiter).pipeTo(stream.writable, { signal: pumpingController.signal });
  // Attach a handler immediately; a provider rejection may happen before it reads the stream.
  void pumping.catch(() => undefined);
  try {
    const result = await dropbox.upload(
      {
        path,
        mode,
        strict_conflict: true,
        autorename: false,
        mute: true,
        ...(expectedHash === null ? {} : { content_hash: expectedHash }),
      },
      length,
      stream.readable,
      input.lane,
    );
    await pumping;
    const object = objectMetadata(result, client.namespace, key);
    if (object.sizeBytes !== length || (expectedHash !== null && object.contentHash !== expectedHash))
      throw failure(Code.DATA_LOSS, 'PROVIDER_RESPONSE_INVALID');
    const response = json(ObjectMetadataSchema, object);
    response.headers.set('etag', '"' + object.revision + '"');
    return { response, addedBytes: object.sizeBytes - replaced };
  } catch (error) {
    pumpingController.abort();
    await stream.readable.cancel().catch(() => undefined);
    try {
      await pumping;
    } catch (streamError) {
      if (streamError instanceof RpcError && streamError.reason === 'UPLOAD_LENGTH_MISMATCH') throw streamError;
    }
    throw error;
  }
}

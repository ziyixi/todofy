import { create } from '@ziyixi/proto/protobuf';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import {
  BatchCreateManifestSchema,
  BatchCreateResponseSchema,
  type BatchCreateManifest,
  type BatchCreateObject,
  type ObjectMetadata,
} from '@ziyixi/proto/storage/objects/v1/objects_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { canWrite } from './access.ts';
import { insufficientSpace, type Dropbox } from './dropbox.ts';
import { MAX_OBJECT_BYTES } from './env.ts';
import { badRequest, failure } from './errors.ts';
import { hex, objectKey, providerPath } from './keys.ts';
import { objectMetadata } from './objects.ts';
import type { ClientRow } from './store.ts';

type BatchPhase = 'start' | 'append' | 'finish' | 'verify';
const DIAGNOSTIC_REASONS = new Set([
  'BATCH_INCOMPLETE',
  'REVISION_CONFLICT',
  'UPLOAD_LENGTH_MISMATCH',
  'UPLOAD_HASH_MISMATCH',
  'NOT_FOUND',
  'BAD_REQUEST',
  'PROVIDER_RESPONSE_INVALID',
  'UNAVAILABLE',
  'CONNECTION_INVALID',
  'NOT_CONFIGURED',
  'INTERNAL',
  'INSUFFICIENT_SPACE',
  'BATCH_NOT_COMMITTED',
]);
const ENTRY_FAILURE_TAGS = new Set([
  'lookup_failed',
  'not_closed',
  'content_hash_mismatch',
  'too_many_write_operations',
  'path',
  'not_found',
  'incorrect_offset',
  'closed',
  'too_large',
  'insufficient_space',
  'payload_too_large',
  'other',
  'file',
  'folder',
  'file_ancestor',
  'conflict',
  'no_write_permission',
]);

/** A JSON object's fields, or null for any other value. */
function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A Dropbox tag from the closed list, or other. */
function knownTag(tag: unknown): string {
  return typeof tag === 'string' && ENTRY_FAILURE_TAGS.has(tag) ? tag : 'other';
}

/** The failed entry's tag, its failure's tag and that failure's detail tag, each from a closed list. */
function entryTags(entry: Record<string, unknown> | null) {
  const tag = entry?.['.tag'];
  const failureRecord = recordOf(entry?.failure);
  const failureTag = failureRecord?.['.tag'];
  const detail =
    failureTag === 'lookup_failed'
      ? failureRecord?.lookup_failed
      : failureTag === 'path'
        ? failureRecord?.path
        : undefined;
  return {
    entry_tag: entry === null ? 'none' : tag === 'success' || tag === 'failure' ? tag : 'other',
    entry_failure_tag: tag !== 'failure' ? 'none' : knownTag(failureTag),
    entry_detail_tag: tag !== 'failure' || detail === undefined ? 'none' : knownTag(recordOf(detail)?.['.tag']),
  };
}

function logFailure(
  error: unknown,
  answer: RpcError,
  phase: BatchPhase,
  finishing: boolean,
  entry: Record<string, unknown> | null,
): void {
  const rpc = error instanceof RpcError ? error : null;
  const tags = entryTags(entry);
  try {
    console.error(
      JSON.stringify({
        event: 'storage_batch_failed',
        phase,
        finish_started: finishing,
        finish_response_received: phase === 'verify',
        ...tags,
        cause_reason:
          rpc === null ? 'UNEXPECTED_ERROR' : DIAGNOSTIC_REASONS.has(rpc.reason) ? rpc.reason : 'UNKNOWN_RPC_ERROR',
        cause_http_status:
          rpc !== null && Number.isInteger(rpc.httpStatus) && rpc.httpStatus >= 100 && rpc.httpStatus <= 599
            ? rpc.httpStatus
            : 0,
        answer_reason: DIAGNOSTIC_REASONS.has(answer.reason) ? answer.reason : 'UNKNOWN_RPC_ERROR',
      }),
    );
  } catch {
    /* Diagnostics must not replace the original request result. */
  }
}

function incomplete(): RpcError {
  return failure(Code.UNAVAILABLE, 'BATCH_INCOMPLETE');
}

/** The answer to a failed batch; only a failure before finish is known to have committed nothing. */
function failedBatch(error: unknown, finishing: boolean): RpcError {
  // Definite answers; either may still follow partial commits of other items, so neither acknowledges the batch.
  if (error instanceof RpcError && (error.reason === 'REVISION_CONFLICT' || error.reason === 'INSUFFICIENT_SPACE'))
    return error;
  // A finish response may describe partial commits; it never authorizes replay of the batch.
  if (finishing) return incomplete();
  // Before finish, a definite refusal such as a rate limit, an invalid connection or a wrong manifest hash keeps its
  // answer; only another failure lets the caller send the same batch again.
  if (error instanceof RpcError && error.httpStatus >= 400 && error.httpStatus < 500) return error;
  return failure(Code.UNAVAILABLE, 'BATCH_NOT_COMMITTED');
}

const HASH_BLOCK_BYTES = 4 * 1024 * 1024;

/** Dropbox content hashes of consecutive manifest items, through native SHA-256 streams without buffering bytes. */
class ItemHashes {
  private readonly items: readonly BatchCreateObject[];
  private item = 0;
  private itemBytes = 0;
  private blockBytes = 0;
  private block: {
    readonly writer: WritableStreamDefaultWriter<ArrayBufferView>;
    readonly digest: Promise<ArrayBuffer>;
  } | null = null;
  private blocks: ArrayBuffer[] = [];

  constructor(items: readonly BatchCreateObject[]) {
    this.items = items;
  }

  /** Rejects as soon as a completed item differs from its manifest hash, before its last bytes are forwarded. */
  async write(chunk: Uint8Array): Promise<void> {
    for (let at = 0; at < chunk.byteLength;) {
      const expected = this.items[this.item];
      if (expected === undefined) throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
      if (this.block === null) {
        const stream = new crypto.DigestStream('SHA-256');
        this.block = { writer: stream.getWriter(), digest: stream.digest };
      }
      const take = Math.min(
        chunk.byteLength - at,
        expected.sizeBytes - this.itemBytes,
        HASH_BLOCK_BYTES - this.blockBytes,
      );
      await this.block.writer.write(chunk.subarray(at, at + take));
      at += take;
      this.itemBytes += take;
      this.blockBytes += take;
      if (this.blockBytes === HASH_BLOCK_BYTES || this.itemBytes === expected.sizeBytes) {
        await this.block.writer.close();
        this.blocks.push(await this.block.digest);
        this.block = null;
        this.blockBytes = 0;
      }
      if (this.itemBytes === expected.sizeBytes) {
        const joined = new Uint8Array(this.blocks.length * 32);
        for (const [index, digest] of this.blocks.entries()) joined.set(new Uint8Array(digest), index * 32);
        if (hex(await crypto.subtle.digest('SHA-256', joined)) !== expected.contentHash)
          throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_HASH_MISMATCH');
        this.blocks = [];
        this.item++;
        this.itemBytes = 0;
      }
    }
  }
}

function records(value: unknown, length: number): Record<string, unknown>[] {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    value.some((item) => typeof item !== 'object' || item === null || Array.isArray(item))
  )
    throw incomplete();
  return value as Record<string, unknown>[];
}

/** The write error of a failed finish entry, such as conflict or insufficient_space. */
function pathFailure(entry: Record<string, unknown>): unknown {
  const error = entry.failure;
  if (entry['.tag'] !== 'failure' || typeof error !== 'object' || error === null || Array.isArray(error))
    return undefined;
  const reason = error as Record<string, unknown>;
  const path = reason.path;
  return reason['.tag'] === 'path' && typeof path === 'object' && path !== null && !Array.isArray(path)
    ? (path as Record<string, unknown>)['.tag']
    : undefined;
}

/** The complete answer, the number of objects it confirms, which the request counters record, and the bytes of those
 * it created, which their namespace's quota total adds (an existing object it reused adds none). */
export interface BatchResult {
  readonly response: Response;
  readonly objectCount: number;
  readonly createdBytes: number;
}

/** The batch request's checked manifest, the body's exact length and the body itself. */
function batchRequest(
  request: Request,
  client: ClientRow,
): { manifest: BatchCreateManifest; length: number; body: NonNullable<Request['body']> } {
  // Every object of a batch is a create (`add`), which an append key may make too.
  if (!canWrite(client)) throw failure(Code.PERMISSION_DENIED, 'READ_ONLY');
  if (
    new URL(request.url).search !== '' ||
    !/^application\/octet-stream(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '')
  )
    badRequest();
  const raw = request.headers.get('x-storage-batch');
  if (raw === null || raw.length > 8192 || /[^\x20-\x7e]/.test(raw)) badRequest();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return badRequest();
  }
  const manifest = fromWire(BatchCreateManifestSchema, value as never, { strict: true }).message;
  if (manifest.objects.length === 0) badRequest();
  const keys = new Set<string>();
  let length = 0;
  for (const item of manifest.objects) {
    const key = objectKey(item.key).toLowerCase();
    if (keys.has(key)) badRequest();
    keys.add(key);
    length += item.sizeBytes;
  }
  if (length > MAX_OBJECT_BYTES) throw failure(Code.RESOURCE_EXHAUSTED, 'UPLOAD_TOO_LARGE', 413);
  const declared = request.headers.get('content-length');
  if (declared === null) throw failure(Code.FAILED_PRECONDITION, 'UPLOAD_LENGTH_MISMATCH', 411);
  if (!/^(0|[1-9][0-9]{0,9})$/.test(declared)) badRequest();
  if (Number(declared) !== length || request.body === null)
    throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
  return { manifest, length, body: request.body };
}

/** The upload session ids start_batch answered: one distinct, non-empty id per object. */
function sessionIds(value: unknown, count: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length !== count ||
    value.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 1024) ||
    new Set(value).size !== value.length
  )
    throw incomplete();
  return value as string[];
}

/** One finish entry as the object it stored: created, or an existing identical object under a create-only key. */
async function verifiedEntry(
  dropbox: Dropbox,
  namespace: string,
  entry: Record<string, unknown>,
  expected: BatchCreateObject,
): Promise<ObjectMetadata> {
  let metadata: ObjectMetadata;
  const failed = pathFailure(entry);
  if (entry['.tag'] === 'success') metadata = objectMetadata({ ...entry, '.tag': 'file' }, namespace, expected.key);
  else if (failed === 'conflict') {
    // With refresh, start, append and finish, 32 conflicts use 36 of an invocation's 50 subrequests.
    const existing = await dropbox.json('files/get_metadata', {
      path: providerPath(namespace, expected.key),
      include_deleted: false,
    });
    if (existing['.tag'] === 'folder') throw failure(Code.ABORTED, 'REVISION_CONFLICT');
    metadata = objectMetadata(existing, namespace, expected.key);
  } else if (failed === 'insufficient_space') throw dropbox.recordFailure(insufficientSpace());
  else throw incomplete();
  if (metadata.sizeBytes !== expected.sizeBytes || metadata.contentHash !== expected.contentHash) {
    if (failed === 'conflict') throw failure(Code.ABORTED, 'REVISION_CONFLICT');
    throw incomplete();
  }
  return metadata;
}

/** The upload's own length or hash refusal, which answers the batch in place of the provider's failure. */
async function streamFailureOf(pumping: Promise<void> | undefined): Promise<RpcError | undefined> {
  if (pumping === undefined) return undefined;
  try {
    await pumping;
  } catch (streamError) {
    if (
      streamError instanceof RpcError &&
      (streamError.reason === 'UPLOAD_LENGTH_MISMATCH' || streamError.reason === 'UPLOAD_HASH_MISMATCH')
    )
      return streamError;
  }
  return undefined;
}

export async function batchCreate(request: Request, client: ClientRow, dropbox: Dropbox): Promise<BatchResult> {
  const { manifest, length, body } = batchRequest(request, client);

  const controller = new AbortController();
  let pumping: Promise<void> | undefined;
  let outgoing: ReadableStream<Uint8Array> | undefined;
  let finishing = false;
  let phase: BatchPhase = 'start';
  let diagnosticEntry: Record<string, unknown> | null = null;
  try {
    const started = await dropbox.json('files/upload_session/start_batch', { num_sessions: manifest.objects.length });
    const sessions = sessionIds(started.session_ids, manifest.objects.length);
    phase = 'append';
    const stream = new FixedLengthStream(length);
    outgoing = stream.readable;
    let received = 0;
    // Each item is checked against its own manifest hash before finish can commit wrong bytes under a create-only key.
    const hashes = new ItemHashes(manifest.objects);
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, target) {
        received += chunk.byteLength;
        if (received > length) throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
        await hashes.write(chunk);
        target.enqueue(chunk);
      },
      flush() {
        if (received !== length) throw failure(Code.INVALID_ARGUMENT, 'UPLOAD_LENGTH_MISMATCH');
      },
    });
    pumping = body.pipeThrough(limiter).pipeTo(stream.writable, { signal: controller.signal });
    void pumping.catch(() => undefined);
    const appended = await dropbox.appendBatch(
      {
        entries: manifest.objects.map((item, index) => ({
          cursor: { session_id: sessions[index], offset: 0 },
          length: item.sizeBytes,
          close: true,
        })),
        content_hash: manifest.contentHash,
      },
      stream.readable,
    );
    await pumping;
    const appendFailure = records(appended.entries, sessions.length).find((entry) => entry['.tag'] !== 'success');
    if (appendFailure !== undefined) {
      diagnosticEntry = appendFailure;
      throw incomplete();
    }

    phase = 'finish';
    finishing = true;
    const finished = await dropbox.json('files/upload_session/finish_batch_v2', {
      entries: manifest.objects.map((item, index) => ({
        cursor: { session_id: sessions[index], offset: item.sizeBytes },
        commit: {
          path: providerPath(client.namespace, item.key),
          mode: { '.tag': 'add' },
          autorename: false,
          strict_conflict: true,
          mute: true,
        },
      })),
    });
    phase = 'verify';
    const objects: ObjectMetadata[] = [];
    let createdBytes = 0;
    for (const [index, entry] of records(finished.entries, sessions.length).entries()) {
      diagnosticEntry = entry;
      const expected = manifest.objects[index];
      if (expected === undefined) throw incomplete();
      const metadata = await verifiedEntry(dropbox, client.namespace, entry, expected);
      objects.push(metadata);
      if (entry['.tag'] === 'success') createdBytes += metadata.sizeBytes;
    }
    const response = Response.json(toWire(BatchCreateResponseSchema, create(BatchCreateResponseSchema, { objects })), {
      headers: { 'cache-control': 'no-store' },
    });
    return { response, objectCount: objects.length, createdBytes };
  } catch (error) {
    controller.abort();
    await outgoing?.cancel().catch(() => undefined);
    const streamFailure = await streamFailureOf(pumping);
    const answer = streamFailure ?? failedBatch(error, finishing);
    logFailure(streamFailure ?? error, answer, phase, finishing, diagnosticEntry);
    throw answer;
  }
}

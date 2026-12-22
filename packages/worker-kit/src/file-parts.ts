/**
 * The owner's files, which are no messages: a page sends a file in parts, each with its SHA-256, and a private bucket
 * keeps every part as an object of its own. So a broken upload goes on with the parts that are missing, and a second copy
 * holds the file in pieces it can take. The Worker moves the bytes between a request and the bucket; whether it may, the
 * app's object says in a call of its own (`PartAnswers`), so that no file passes through the object.
 *
 * - `putPart`: a part from the owner's page, or from a program over a binding, checked, into the bucket;
 * - `pouredParts`: the parts one right after the other, as the body of one answer;
 * - `partKey`, `partCount` and `partBytes`: where a part is, how many there are and how long one is;
 * - `deleteUnder`: a step of deleting what lies under a prefix.
 *
 * Nothing here logs: keys and sizes are the owner's.
 */
import { CSRF_HEADER, ownerAppOrigins, verifyCsrf } from '@ziyixi/edge-auth';
import type { RpcError } from '@ziyixi/proto/rpc-status';
import { within } from './dependency.ts';
import type { RouteContext, Routed } from './front-door.ts';
import type { OwnerServiceEnv } from './owner-service.ts';

/** The request header with a part's SHA-256, in lower-case hexadecimal digits. */
export const PART_SHA256_HEADER = 'x-part-sha256';
const SHA256 = /^[0-9a-f]{64}$/;
/** The code in R2's error for a body that is not what its SHA-256 says; any other error is the bucket's own trouble. */
const WRONG_SHA256 = /\(10037\)/;
/** A part may take this long to arrive: 16 MiB over a line of half a megabit a second. */
const PUT_MS = 300_000;
/** The bucket opens a part within this time. */
const OPEN_MS = 25_000;

/** The key of a part below its file's prefix; the keys of up to 1000 parts are in the parts' order. */
export const partKey = (prefix: string, part: number): string => prefix + String(part).padStart(3, '0');
/** How many parts a file of `bytes` has. */
export const partCount = (bytes: number, partSize: number): number => Math.ceil(bytes / partSize);
/** How long a part is: only the last one is shorter; 0 for a part the file does not have. */
export const partBytes = (bytes: number, partSize: number, part: number): number =>
  Math.max(0, Math.min(partSize, bytes - part * partSize));

/** A part as it must be, or as it is. */
export interface Part {
  readonly bytes: number;
  /** Its SHA-256; empty for one that is not here yet. */
  readonly sha256: string;
}

/** What the app's object answers, or the reason it refuses with. */
export type Answer<T, Reason extends string> = { readonly ok: T } | { readonly refused: Reason };

/** The two calls to the app's object around the bytes of a part. */
export interface PartAnswers<Reason extends string> {
  /** How long the part must be, and the SHA-256 of the one that is here. */
  readonly expect: () => Promise<Answer<Part, Reason>>;
  /** Notes the part once the bucket holds it: the file may have changed its state meanwhile. */
  readonly keep: (part: Part) => Promise<Answer<unknown, Reason>>;
}

export interface PutPartOptions<Reason extends string> extends PartAnswers<Reason> {
  readonly bucket: Pick<R2Bucket, 'put'>;
  readonly key: string;
  /** The app's error for a reason. */
  readonly error: (reason: NoInfer<Reason> | 'BAD_REQUEST' | 'CSRF_FAILED', message?: string) => RpcError;
}

/** Whether a request that is no JSON comes from the owner's page: the same checks as the API's (edge-auth SPEC §4). */
export async function fromOwnerPage<E extends OwnerServiceEnv>({
  request,
  env,
  url,
}: Pick<RouteContext<E>, 'request' | 'env' | 'url'>): Promise<boolean> {
  const claims = {
    'content-type': 'application/json',
    origin: request.headers.get('origin') ?? '',
    [CSRF_HEADER]: request.headers.get(CSRF_HEADER) ?? '',
  };
  // The login passed already; on the loopback it did by the development bypass.
  const origins = ownerAppOrigins(env.PUBLIC_HOST ?? null, url, env.DEV_AUTH_BYPASS === 'true');
  const checked = await verifyCsrf(new Request(url, { method: 'PUT', headers: claims }), { allowedOrigins: origins });
  return checked.ok;
}

/** Puts the part a request carries into the bucket; a part that is here already is not read again. */
export async function putPart<E extends OwnerServiceEnv, Reason extends string>(
  context: RouteContext<E>,
  { bucket, key, error, expect, keep }: PutPartOptions<Reason>,
): Promise<Routed> {
  const { request, fail } = context;
  if (context.bound !== true && !(await fromOwnerPage(context))) return fail(error('CSRF_FAILED'));
  const sha256 = request.headers.get(PART_SHA256_HEADER) ?? '';
  if (!SHA256.test(sha256)) return fail(error('BAD_REQUEST', `${PART_SHA256_HEADER} is not a SHA-256`));
  const expected = await expect();
  if ('refused' in expected) return fail(error(expected.refused));
  if (expected.ok.sha256 !== sha256) {
    const { bytes } = expected.ok;
    if (request.body === null || Number(request.headers.get('content-length')) !== bytes)
      return fail(error('BAD_REQUEST', 'the part is not as long as it should be'));
    try {
      // R2 hashes the bytes as they arrive and keeps nothing of a part that is another one.
      await within('bucket', PUT_MS, bucket.put(key, request.body, { sha256 }));
    } catch (failure) {
      if (failure instanceof Error && WRONG_SHA256.test(failure.message))
        return fail(error('BAD_REQUEST', 'the part is not what its SHA-256 says'));
      // The front door answers UNAVAILABLE: the page sends the part again.
      throw failure;
    }
    const kept = await keep({ bytes, sha256 });
    if ('refused' in kept) return fail(error(kept.refused));
  }
  return { response: Response.json({}) };
}

async function opened(bucket: Pick<R2Bucket, 'get'>, key: string): Promise<ReadableStream> {
  const object = await within('bucket', OPEN_MS, bucket.get(key));
  if (object === null) throw new Error('a part is missing');
  return object.body;
}

/**
 * The parts one right after the other, `bytes` in all. Throws when the first one cannot be opened. A later one that
 * fails breaks the answer off, which its length shows.
 */
export async function pouredParts(
  bucket: Pick<R2Bucket, 'get'>,
  keys: readonly string[],
  bytes: number,
): Promise<ReadableStream> {
  const [first = '', ...others] = keys;
  const start = await opened(bucket, first);
  const { readable, writable } = new FixedLengthStream(bytes);
  const pour = async (): Promise<void> => {
    try {
      await start.pipeTo(writable, { preventClose: true });
      for (const key of others) await (await opened(bucket, key)).pipeTo(writable, { preventClose: true });
      await writable.close();
    } catch (error) {
      // Without this a reader would wait for ever.
      await writable.abort(error).catch(() => undefined);
    }
  };
  void pour();
  return readable;
}

/** Deletes up to a page of the objects under `prefix`; whether none is left. */
export async function deleteUnder(bucket: Pick<R2Bucket, 'delete' | 'list'>, prefix: string): Promise<boolean> {
  const { objects, truncated } = await bucket.list({ prefix });
  if (objects.length > 0) await bucket.delete(objects.map(({ key }) => key));
  return !truncated;
}

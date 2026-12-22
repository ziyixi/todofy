/**
 * The files of the books, which are no messages (../../docs/design.md "Files"). The Worker moves their bytes between a
 * request and a bucket; whether it may, BooksState says first in a call of its own (state.ts), so that no file passes
 * through the object.
 *
 * - `PUT /upload/{book}/{part}`: a part of the owner's file, with its SHA-256, which R2 checks as it arrives;
 * - `GET /files/{book}/{revision}/{path}`: a converted file, which never changes under its address;
 * - `GET /originals/{book}`: the owner's file as it came, put together again;
 * - the converter's `GET …/books/{book}/parts/{part}` and `PUT …/books/{book}/files/{path}`, under a lease.
 */
import { CSRF_HEADER, ownerAppOrigins, verifyCsrf } from '@ziyixi/edge-auth';
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { booksState, type Env } from './env.ts';
import { CONVERTED_FILE_MAX_BYTES } from './limits.ts';
import { booksError } from './reasons.ts';

type Context = RouteContext<Env>;

const BOOK = '([a-z0-9-]{8,40})';
/** The converter's files: `book.json`, `c012.json`, `f/p12-3.webp`, `p/12.webp`. */
const PATH = '((?:[a-z]/)?[a-z0-9][a-z0-9-]{0,60}\\.(json|webp))';
const UPLOAD = new RegExp(`^/upload/${BOOK}/(\\d{1,3})$`);
const CONVERTED = new RegExp(`^/files/${BOOK}/(\\d{1,6})/${PATH}$`);
const ORIGINAL = new RegExp(`^/originals/${BOOK}$`);
const TYPES: Readonly<Record<string, string>> = { json: 'application/json; charset=utf-8', webp: 'image/webp' };
const SHA256 = /^[0-9a-f]{64}$/;

export const originalsPrefix = (book: string): string => `evidence/originals/${book}/`;
export const partKey = (book: string, part: number): string =>
  `${originalsPrefix(book)}${String(part).padStart(3, '0')}`;
export const revisionPrefix = (book: string, revision: number): string => `${book}/${String(revision)}/`;

/** The groups a pattern took from a path that matched it. */
function taken(pattern: RegExp, path: string): readonly string[] | null {
  return pattern.exec(path)?.slice(1) ?? null;
}

/** Whether a request that is no JSON comes from the owner's page: the same checks as the API's (edge-auth SPEC §4). */
async function fromPage({ request, env, url }: Context): Promise<boolean> {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const name of ['origin', CSRF_HEADER]) headers.set(name, request.headers.get(name) ?? '');
  // The login passed already; on the loopback it did by the development bypass.
  const allowedOrigins = ownerAppOrigins(env.PUBLIC_HOST ?? null, url, env.DEV_AUTH_BYPASS === 'true');
  return (await verifyCsrf(new Request(url, { method: 'PUT', headers }), { allowedOrigins })).ok;
}

const done = (): Routed => ({ response: Response.json({}) });

async function upload(context: Context, book: string, part: number): Promise<Routed> {
  const { request, env, fail } = context;
  if (!(await fromPage(context))) return fail(booksError('CSRF_FAILED'));
  const sha256 = request.headers.get('x-part-sha256') ?? '';
  if (!SHA256.test(sha256)) return fail(booksError('BAD_REQUEST', 'x-part-sha256 is not a SHA-256'));
  const state = booksState(env);
  const expected = await state.expectPart(book, part);
  if ('refused' in expected) return fail(booksError(expected.refused));
  if (expected.ok.sha256 !== sha256) {
    const { bytes } = expected.ok;
    if (request.body === null || Number(request.headers.get('content-length')) !== bytes)
      return fail(booksError('BAD_REQUEST', 'the part is not as long as it should be'));
    try {
      await env.BACKUPS.put(partKey(book, part), request.body, { sha256 });
    } catch {
      return fail(booksError('BAD_REQUEST', 'the part is not what its SHA-256 says'));
    }
    const kept = await state.keepPart(book, { part, bytes, sha256 });
    if ('refused' in kept) return fail(booksError(kept.refused));
  }
  return done();
}

async function converted({ env, fail, head }: Context, key: string, type: string): Promise<Routed> {
  const object = await env.FILES.get(key);
  if (object === null) return fail(booksError('NOT_FOUND'));
  const headers = { 'content-type': TYPES[type] ?? '', etag: object.httpEtag };
  return { response: new Response(head ? null : object.body, { headers }), asset: true };
}

/** The parts of a file one after another. */
async function pour(bucket: R2Bucket, keys: readonly string[], into: WritableStream<Uint8Array>): Promise<void> {
  for (const key of keys) {
    const object = await bucket.get(key);
    if (object === null) {
      await into.abort(new Error('a part is missing'));
      return;
    }
    await object.body.pipeTo(into, { preventClose: true });
  }
  await into.close();
}

async function original({ env, fail }: Context, book: string): Promise<Routed> {
  const found = await booksState(env).original(book);
  if ('refused' in found) return fail(booksError(found.refused));
  const { bytes, parts, title } = found.ok;
  const { readable, writable } = new FixedLengthStream(bytes);
  const keys = Array.from({ length: parts }, (_, part) => partKey(book, part));
  // The answer is on its way when a part fails: the download then breaks off, which its length shows.
  void pour(env.BACKUPS, keys, writable).catch(() => undefined);
  const name = encodeURIComponent(`${title.replace(/[\\/:*?"<>|\n]+/g, ' ').trim() || 'book'}.pdf`);
  return {
    response: new Response(readable, {
      headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename*=UTF-8''${name}` },
    }),
  };
}

/** The owner's paths outside the API; undefined for any other. */
export async function ownerFiles(context: Context): Promise<Routed | undefined> {
  const { request, url, head, methodNotAllowed } = context;
  const reads = request.method === 'GET' || head;
  const [book, part] = taken(UPLOAD, url.pathname) ?? [];
  if (book !== undefined)
    return request.method === 'PUT' ? upload(context, book, Number(part)) : methodNotAllowed('PUT');
  const [from, revision, path, type] = taken(CONVERTED, url.pathname) ?? [];
  if (from !== undefined && path !== undefined)
    return reads
      ? converted(context, revisionPrefix(from, Number(revision)) + path, type ?? '')
      : methodNotAllowed('GET, HEAD');
  const [whole] = taken(ORIGINAL, url.pathname) ?? [];
  if (whole !== undefined) return request.method === 'GET' ? original(context, whole) : methodNotAllowed('GET');
  return undefined;
}

const CONVERTER_PART = new RegExp(`^books/${BOOK}/parts/(\\d{1,3})$`);
const CONVERTER_FILE = new RegExp(`^books/${BOOK}/files/${PATH}$`);

/** The converter's files (convert.ts); undefined for a path that is a call of its API. The caller has its token. */
export async function converterFiles(context: Context, path: string): Promise<Routed | undefined> {
  const { request, env, fail } = context;
  const lease = request.headers.get('x-lease') ?? '';
  const [book, part] = taken(CONVERTER_PART, path) ?? [];
  if (book !== undefined && request.method === 'GET') {
    if ((await booksState(env).leased(book, lease)) === null) return fail(booksError('LEASE_LOST'));
    const object = await env.BACKUPS.get(partKey(book, Number(part)));
    if (object === null) return fail(booksError('NOT_FOUND'));
    const headers = { 'content-type': 'application/octet-stream', 'content-length': String(object.size) };
    return { response: new Response(object.body, { headers }) };
  }
  const [to, file, type] = taken(CONVERTER_FILE, path) ?? [];
  if (to === undefined || file === undefined || request.method !== 'PUT') return undefined;
  const revision = await booksState(env).leased(to, lease);
  if (revision === null) return fail(booksError('LEASE_LOST'));
  const length = Number(request.headers.get('content-length') ?? Number.NaN);
  if (request.body === null || !(length > 0 && length <= CONVERTED_FILE_MAX_BYTES))
    return fail(booksError('BAD_REQUEST', 'the file has no length, or is too large'));
  const sha256 = request.headers.get('x-part-sha256') ?? '';
  if (!SHA256.test(sha256)) return fail(booksError('BAD_REQUEST', 'x-part-sha256 is not a SHA-256'));
  await env.FILES.put(revisionPrefix(to, revision) + file, request.body, {
    sha256,
    httpMetadata: { contentType: TYPES[type ?? ''] ?? '' },
  });
  return done();
}

/** Deletes up to a page of the objects under `prefix`; whether none is left. */
export async function deletePage(bucket: R2Bucket, prefix: string): Promise<boolean> {
  const { objects, truncated } = await bucket.list({ prefix });
  if (objects.length > 0) await bucket.delete(objects.map(({ key }) => key));
  return !truncated;
}

/** What a conversion left under `prefix`: its files and their size. */
export async function measure(bucket: R2Bucket, prefix: string): Promise<{ names: Set<string>; bytes: number }> {
  const names = new Set<string>();
  let bytes = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
    for (const { key, size } of page.objects) {
      names.add(key.slice(prefix.length));
      bytes += size;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return { names, bytes };
}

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
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { within } from '@ziyixi/worker-kit/dependency';
import { PART_SHA256_HEADER, partKey as keyBelow, pouredParts, putPart } from '@ziyixi/worker-kit/file-parts';
import { booksState, type Env } from './env.ts';
import { CONVERTED_FILE_MAX_BYTES, FILE_WAIT_MS } from './limits.ts';
import { booksError } from './reasons.ts';

type Context = RouteContext<Env>;

const BOOK = '([a-z0-9-]{8,40})';
/** The converter's files: `book.json`, `c012.json`, `f/p12-3.webp`, `p/12.webp`. */
const PATH = '((?:[a-z]/)?[a-z0-9][a-z0-9-]{0,60}\\.(json|webp))';
const UPLOAD = new RegExp(`^/upload/${BOOK}/(\\d{1,3})$`);
const CONVERTED = new RegExp(`^/files/${BOOK}/(\\d{1,9})/${PATH}$`);
const ORIGINAL = new RegExp(`^/originals/${BOOK}$`);
const TYPES: Readonly<Record<string, string>> = { json: 'application/json; charset=utf-8', webp: 'image/webp' };
const SHA256 = /^[0-9a-f]{64}$/;

export const originalsPrefix = (book: string): string => `evidence/originals/${book}/`;
export const partKey = (book: string, part: number): string => keyBelow(originalsPrefix(book), part);
export const revisionPrefix = (book: string, revision: number): string => `${book}/${String(revision)}/`;

/** The groups a pattern took from a path that matched it. */
function taken(pattern: RegExp, path: string): readonly string[] | null {
  return pattern.exec(path)?.slice(1) ?? null;
}

const done = (): Routed => ({ response: Response.json({}) });

function upload(context: Context, book: string, part: number): Promise<Routed> {
  const state = booksState(context.env);
  return putPart(context, {
    bucket: context.env.BACKUPS,
    key: partKey(book, part),
    error: booksError,
    expect: () => state.expectPart(book, part),
    keep: (kept) => state.keepPart(book, { part, ...kept }),
  });
}

async function converted({ env, fail, head }: Context, key: string, type: string): Promise<Routed> {
  const read = (): Promise<R2ObjectBody | null> => within('R2', FILE_WAIT_MS, env.FILES.get(key));
  // R2 fails now and then, and a picture that failed stays broken on the page.
  const object = await read().catch(read);
  if (object === null) return fail(booksError('NOT_FOUND'));
  const headers = { 'content-type': TYPES[type] ?? '', etag: object.httpEtag };
  return { response: new Response(head ? null : object.body, { headers }), asset: true };
}

async function original({ env, fail }: Context, book: string): Promise<Routed> {
  const found = await booksState(env).original(book);
  if ('refused' in found) return fail(booksError(found.refused));
  const { bytes, parts, title } = found.ok;
  const keys = Array.from({ length: parts }, (_, part) => partKey(book, part));
  const file = await pouredParts(env.BACKUPS, keys, bytes);
  const name = encodeURIComponent(`${title.replace(/[\\/:*?"<>|\n]+/g, ' ').trim() || 'book'}.pdf`);
  return {
    response: new Response(file, {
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
  // The slash in `f/p12-3.webp` as a client writes it that was generated from the entry's OpenAPI document.
  const [from, revision, path, type] = taken(CONVERTED, url.pathname.replace(/%2F/gi, '/')) ?? [];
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
  const sha256 = request.headers.get(PART_SHA256_HEADER) ?? '';
  if (!SHA256.test(sha256)) return fail(booksError('BAD_REQUEST', `${PART_SHA256_HEADER} is not a SHA-256`));
  await env.FILES.put(revisionPrefix(to, revision) + file, request.body, {
    sha256,
    httpMetadata: { contentType: TYPES[type ?? ''] ?? '' },
  });
  return done();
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

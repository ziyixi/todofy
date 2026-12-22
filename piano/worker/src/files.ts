/**
 * What the owner's page fetches besides the API. The Worker moves the bytes between a request and the bucket; whether it
 * may, PianoState says first in a call of its own (state.ts), so that no file passes through the object.
 *
 * - `PUT /upload/{piece}/{part}`: a part of the piece's files, taken one right after the other as one;
 * - `GET /files/{piece}`: all of them again, as they came. The page knows where each begins (Piece.file_sizes);
 * - the page's own files, which are in web/dist: its scripts, and what makes it an app on the iPad.
 */
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { partKey, pouredParts, putPart } from '@ziyixi/worker-kit/file-parts';
import { pianoState, type Env } from './env.ts';
import { pianoError } from './reasons.ts';

type Context = RouteContext<Env>;

const UPLOAD = /^\/upload\/([a-z0-9-]{8,40})\/(\d{1,3})$/;
const FILES = /^\/files\/([a-z0-9-]{8,40})$/;
/** A path whose last segment has an ending names a file, never a view of the page. */
const PAGE_FILE = /\.(?!html$)[a-z0-9]+$/;
const SERVICE_WORKER = '/sw.js';

/** Where the bucket keeps a piece's files, beside the backups: every backup names them (backup.ts). */
export const filesPrefix = (piece: string): string => `evidence/scores/${piece}/`;

function upload(context: Context, piece: string, part: number): Promise<Routed> {
  const state = pianoState(context.env);
  return putPart(context, {
    bucket: context.env.BACKUPS,
    key: partKey(filesPrefix(piece), part),
    error: pianoError,
    expect: () => state.expectPart(piece, part),
    keep: (kept) => state.keepPart(piece, { part, ...kept }),
  });
}

async function download({ env, fail, head }: Context, piece: string): Promise<Routed> {
  const found = await pianoState(env).files(piece);
  if ('refused' in found) return fail(pianoError(found.refused));
  const { bytes, parts, etag } = found.ok;
  const keys = Array.from({ length: parts }, (_, part) => partKey(filesPrefix(piece), part));
  const headers = { 'content-type': 'application/octet-stream', 'content-length': String(bytes), etag };
  return { response: new Response(head ? null : await pouredParts(env.BACKUPS, keys, bytes), { headers }) };
}

/**
 * A file of the page. The assets answer a path they do not have with the page itself, which is right for a view and
 * wrong for a file: a service worker would keep it as the script it asked for.
 */
async function pageFile({ request, env, url, fail }: Context): Promise<Routed> {
  const response = await env.ASSETS.fetch(request);
  const type = response.headers.get('content-type') ?? '';
  if (response.status === 404 || type.startsWith('text/html')) {
    await response.body?.cancel();
    return fail(pianoError('NOT_FOUND'));
  }
  // The browser asks for the service worker again at every start; the name of any other file changes with its bytes.
  if (url.pathname === SERVICE_WORKER) return { response, cacheControl: 'no-cache' };
  return { response, asset: url.pathname.startsWith('/assets/') };
}

/** The files of the pieces, which a program may ask for too; undefined for any other path. */
export async function pieceFiles(context: Context): Promise<Routed | undefined> {
  const { request, url, head, methodNotAllowed } = context;
  const [, to, part] = UPLOAD.exec(url.pathname) ?? [];
  if (to !== undefined) return request.method === 'PUT' ? upload(context, to, Number(part)) : methodNotAllowed('PUT');
  const [, from] = FILES.exec(url.pathname) ?? [];
  if (from === undefined) return undefined;
  return request.method === 'GET' || head ? download(context, from) : methodNotAllowed('GET, HEAD');
}

/** The owner's paths outside the API; undefined for any other. */
export async function ownerFiles(context: Context): Promise<Routed | undefined> {
  const { request, url, head, methodNotAllowed } = context;
  const answered = await pieceFiles(context);
  if (answered !== undefined) return answered;
  if (!PAGE_FILE.test(url.pathname) || url.pathname.startsWith('/api/')) return undefined;
  return request.method === 'GET' || head ? pageFile(context) : methodNotAllowed('GET, HEAD');
}

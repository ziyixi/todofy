/**
 * The converter's door: every path under `/api/convert/v1/` takes its bearer token, and nothing else does. The Worker
 * holds the token's digest only; the converter and the release each derive the token from a key they hold already
 * (deploy/deploy-vars.mjs). A call that is a message goes to BooksState (convert.ts), a file to its bucket (files.ts), a
 * scanned page to a model (pages.ts).
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { constantTimeEqual } from '@ziyixi/edge-auth';
import { extract } from '@ziyixi/tracing';
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { booksState, type Env } from './env.ts';
import { converterFiles } from './files.ts';
import { CONVERT_BODY_BYTES } from './limits.ts';
import { converterPages } from './pages.ts';
import { booksError } from './reasons.ts';

const PREFIX = '/api/convert/v1/';
const DIGEST = /^[0-9a-f]{64}$/;

async function allowed(request: Request, env: Env): Promise<boolean> {
  const [, token] = /^Bearer (\S{16,512})$/.exec(request.headers.get('authorization') ?? '') ?? [];
  if (token === undefined) return false;
  const sent = await sha256Hex(new TextEncoder().encode(token));
  return [env.CONVERT_TOKEN_SHA256, env.CONVERT_TOKEN_SHA256_PREVIOUS]
    .map((accepted) => DIGEST.test(accepted ?? '') && constantTimeEqual(sent, accepted ?? ''))
    .includes(true);
}

export async function converter(context: RouteContext<Env>): Promise<Routed | undefined> {
  const { request, env, url, requestId, fail } = context;
  if (!url.pathname.startsWith(PREFIX)) return undefined;
  if (!(await allowed(request, env))) return fail(booksError('UNAUTHORIZED'));
  extract(request.headers);
  const path = url.pathname.slice(PREFIX.length);
  const file = (await converterFiles(context, path)) ?? (await converterPages(context, path));
  if (file !== undefined) return file;
  if (Number(request.headers.get('content-length') ?? '0') > CONVERT_BODY_BYTES)
    return fail(booksError('BAD_REQUEST', 'the request body is too large'));
  const headers = new Headers(request.headers);
  headers.delete('authorization');
  headers.set('x-request-id', requestId);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const forwarded = new Request(url, {
    method: request.method,
    headers,
    ...(hasBody ? { body: await request.arrayBuffer() } : {}),
  });
  return { response: await booksState(env).fetch(forwarded) };
}

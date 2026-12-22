import { readCapped } from '@ziyixi/proto/read-capped';
import { Code, RpcError, statusBody } from '@ziyixi/proto/rpc-status';
import { DOMAIN } from './env.ts';

export function failure(code: Code, reason: string, httpStatus?: number): RpcError {
  return new RpcError(code, reason, 'Storage request failed.', httpStatus === undefined ? {} : { httpStatus });
}

/** A provider rate limit's answer: the caller may send the same request again after `retryAfter` seconds. */
const RATE_LIMITED = [Code.UNAVAILABLE, 'UNAVAILABLE', 'Storage provider is temporarily unavailable.'] as const;

export function rateLimited(retryAfter: string): RpcError {
  return new RpcError(...RATE_LIMITED, { httpStatus: 429, headers: { 'retry-after': retryAfter } });
}

/** A write the queue refused before Dropbox saw its commit (write-queue.ts): nothing of it is stored. */
export class WriteRefused extends RpcError {
  constructor(seconds: number) {
    super(...RATE_LIMITED, { httpStatus: 429, headers: { 'retry-after': String(seconds) } });
  }
}

export function badRequest(): never {
  throw failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
}

export function errorResponse(error: unknown, requestId: string, head = false): Response {
  const problem = error instanceof RpcError ? error : failure(Code.INTERNAL, 'INTERNAL');
  return new Response(head ? null : JSON.stringify(statusBody(problem, { domain: DOMAIN, requestId })), {
    status: problem.httpStatus,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...problem.headers },
  });
}

/** A small JSON body; anything else (none, larger, unreadable, not UTF-8 JSON) is a bad request. */
export async function readJson(message: Response | Request, limit = 65536): Promise<unknown> {
  const bytes = message.body === null ? null : await readCapped(message.body, limit).catch(() => null);
  if (bytes === null) badRequest();
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
  } catch {
    return badRequest();
  }
}

/**
 * The answer every coordinator RPC method returns, and the core's few HTTP responses.
 */
import { ApiError, MESSAGES } from '../core/api-errors.ts';

export const JSON_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export interface CoreResult {
  readonly status: number;
  readonly body: string | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly retry_after: number | null;
}

export class Result {
  readonly status: number;
  readonly body: string | null;
  readonly code: ApiError | null;
  readonly retryAfter: number | null;

  constructor(
    status: number,
    body: string | null = null,
    code: ApiError | null = null,
    retryAfter: number | null = null,
  ) {
    this.status = status;
    this.body = body;
    this.code = code;
    this.retryAfter = retryAfter;
  }

  wire(): CoreResult {
    return {
      status: this.status,
      body: this.body,
      error: this.code === null ? null : { code: this.code, message: MESSAGES[this.code] },
      retry_after: this.retryAfter,
    };
  }
}

export const NO_CONTENT = new Result(204);

export function ok(data: unknown): Result {
  return new Result(200, JSON.stringify(data));
}

export function failed(status: number, code: ApiError, retryAfter: number | null = null): Result {
  return new Result(status, null, code, retryAfter);
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function errorResponse(
  status: number,
  code: ApiError,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const requestId = randomHex(8);
  console.log(JSON.stringify({ request_id: requestId, status, code }));
  const body = { error: { code, message: MESSAGES[code], request_id: requestId } };
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

export function notFound(): Response {
  return errorResponse(404, ApiError.NOT_FOUND);
}

/**
 * The owner's browser transport to an app's own UI API (`<app>.ui.v*` over the shared HTTP transcoder): same-origin
 * requests with the Access cookie, JSON mutations with `X-CSRF-Token: 1`, every failure an ApiError with the UI's
 * copy, and the request helpers each action uses (a request ID, a bounded list, one retry of a transient failure).
 * Authorization failures come back as errors; nothing is replayed automatically.
 *
 * Each app keeps its own copy for the reasons it explains differently (`messages`) and may read one detail message
 * from a failed Status (`detail`, e.g. the current record an ETAG_MISMATCH carries).
 */
import {
  HttpEncodeError,
  HttpResponseError,
  RpcStatusError,
  type HttpCall,
  type HttpSend,
} from '@ziyixi/proto/http-client';
import type { Status } from '@ziyixi/proto/rpc-status';

/** One browser request, through the last response byte. */
const REQUEST_MS = 120_000;

/** The header every mutation carries; the Worker checks it (and Origin) before it reads the body. */
export const CSRF_HEADER = 'X-CSRF-Token';

/** Shown when fetch itself fails: no network, or Access redirected an expired session (redirect: 'error'). */
export const NETWORK_MESSAGE = '网络异常，或登录已过期，请稍后重试或刷新页面';

/** Shown for anything that is not an ApiError. */
export const GENERIC_MESSAGE = '出了点问题，请稍后重试';

/** A failed call: the HTTP status, the ErrorInfo reason (or NETWORK_ERROR / BAD_REQUEST / BAD_RESPONSE) and the copy. */
export class ApiError<D = unknown> extends Error {
  readonly status: number;
  /** The ErrorInfo reason, or NETWORK_ERROR / BAD_RESPONSE when no Status came back. */
  readonly reason: string;
  /** The detail the app reads from the failed Status (`ErrorCopy.detail`), or null. */
  readonly detail: D | null;

  constructor(status: number, reason: string, message: string, detail: D | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reason = reason;
    this.detail = detail;
  }

  /** Worth repeating with the same request_id: the network, a failed dependency, or a proxy's page. */
  get transient(): boolean {
    if (this.reason === 'INTERNAL' || this.reason === 'BAD_REQUEST') return false;
    return this.status === 0 || this.status >= 500 || this.reason === 'BAD_RESPONSE';
  }
}

/** How an app explains failures: its own copy by reason (the rest show the server's LocalizedMessage), and a detail. */
export interface ErrorCopy<D = unknown> {
  readonly messages?: Readonly<Record<string, string>>;
  readonly detail?: (status: Status) => D | undefined;
}

/** Any failure of a call as an ApiError. */
export function toApiError<D = unknown>(error: unknown, copy: ErrorCopy<D> = {}): ApiError<D> {
  if (error instanceof ApiError) return error as ApiError<D>;
  if (error instanceof RpcStatusError) {
    const { status } = error;
    const reason = status.reason ?? 'BAD_RESPONSE';
    const message = copy.messages?.[reason] ?? status.localizedMessage?.message ?? `请求失败（${reason}）`;
    return new ApiError<D>(status.httpStatus, reason, message, copy.detail?.(status) ?? null);
  }
  // Nothing was sent: the same input fails the same way, so it is a 400, never a network failure to retry.
  if (error instanceof HttpEncodeError) return new ApiError<D>(400, 'BAD_REQUEST', '输入有误');
  if (error instanceof HttpResponseError)
    return new ApiError<D>(error.httpStatus, 'BAD_RESPONSE', `服务返回了无法识别的响应（HTTP ${error.httpStatus}）`);
  return new ApiError<D>(0, 'BAD_RESPONSE', '服务返回了无法识别的响应');
}

/** The message to show for a failure. */
export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : GENERIC_MESSAGE;
}

/**
 * Sends one transcoded call to this origin. redirect: 'error' so an expired Access session surfaces as an error, not as
 * the login page's HTML; JSON mutations carry the CSRF header. `onResponse` sees every answer first (a build check).
 */
export function sameOriginSend(onResponse?: (response: Response) => Promise<void> | void): HttpSend {
  return async (call: HttpCall) => {
    const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(call.httpMethod);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (mutation || call.body !== undefined) headers['Content-Type'] = 'application/json';
    if (mutation) headers[CSRF_HEADER] = '1';
    let response: Response;
    try {
      response = await fetch(call.url, {
        method: call.httpMethod,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_MS),
        ...(call.body === undefined ? {} : { body: call.body }),
      });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', NETWORK_MESSAGE);
    }
    await onResponse?.(response);
    return response;
  };
}

/**
 * Every rpc of `client`, its failures turned into ApiErrors with `copy`:
 * `withApiErrors(createHttpClient(MailsortUiService, sameOriginSend()), COPY).getLabel({ name })`.
 */
export function withApiErrors<C extends object, D = unknown>(client: C, copy: ErrorCopy<D> = {}): C {
  const wrapped: Record<string, (request: unknown) => Promise<unknown>> = {};
  for (const [name, method] of Object.entries(client) as [string, (request: unknown) => Promise<unknown>][]) {
    wrapped[name] = (request) =>
      method(request).catch((error: unknown) => {
        throw toApiError(error, copy);
      });
  }
  return wrapped as C;
}

/** A fresh AIP-155 request ID (UUID4) for one user action. */
export function newRequestId(): string {
  return crypto.randomUUID();
}

/** Every item of a list, page by page (`get` answers one page and its next token), at most `maxPages` pages. */
export async function listAll<T>(
  get: (pageToken: string) => Promise<{ items: T[]; next: string }>,
  maxPages = 20,
): Promise<T[]> {
  const items: T[] = [];
  let pageToken = '';
  for (let page = 0; page < maxPages; page++) {
    const answer = await get(pageToken);
    items.push(...answer.items);
    pageToken = answer.next;
    if (pageToken === '') break;
  }
  return items;
}

/** Runs a mutation, repeating it once after a short pause when the failure was transient (same request_id). */
export async function withRetry<T>(run: () => Promise<T>, pauseMs = 800): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ApiError) || !error.transient) throw error;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    return run();
  }
}

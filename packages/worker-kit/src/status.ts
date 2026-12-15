/**
 * The google.rpc.Status answers an owner-app Worker writes for its own refusals (the front door's and its service
 * entrypoint's, before the object's transcoder), built from the app's API domain and reason table. The table, its codes
 * and its user-facing copy stay in the app (its reasons.ts); `localize` is the same function the app gives its
 * transcoder, so a refusal reads the same whichever side wrote it.
 */
import { statusBody, type RpcError } from '@ziyixi/proto/rpc-status';

/** A reason's user-facing copy (google.rpc.LocalizedMessage). */
export interface LocalizedMessage {
  locale: string;
  message: string;
}

/** What `statusResponses` builds for one owner API. */
export interface StatusResponses {
  /** The zh-CN LocalizedMessage of a reason the app's table holds; undefined for any other reason. */
  readonly localize: (reason: string) => LocalizedMessage | undefined;
  /**
   * The Status response of a refusal: the body with ErrorInfo (the API's domain), RequestInfo (the request ID) and the
   * reason's LocalizedMessage, at the error's HTTP status, not stored and never sniffed, with the error's own headers
   * (Allow, Retry-After); no body for HEAD.
   */
  readonly errorResponse: (error: RpcError, requestId: string, head?: boolean) => Response;
}

/** The Status answers of the owner API at `domain` whose reason table is `reasons` (each reason's zh-CN copy). */
export function statusResponses(
  domain: string,
  reasons: Readonly<Record<string, { readonly zh: string }>>,
): StatusResponses {
  const localize = (reason: string): LocalizedMessage | undefined => {
    const entry = Object.hasOwn(reasons, reason) ? reasons[reason] : undefined;
    return entry === undefined ? undefined : { locale: 'zh-CN', message: entry.zh };
  };
  const errorResponse = (error: RpcError, requestId: string, head = false): Response => {
    const body = statusBody(error, { domain, requestId, localized: localize(error.reason) });
    const response = new Response(head ? null : JSON.stringify(body), {
      status: error.httpStatus,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
    for (const [name, value] of Object.entries(error.headers)) response.headers.set(name, value);
    return response;
  };
  return { localize, errorResponse };
}

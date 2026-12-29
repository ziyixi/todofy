/**
 * The google.rpc.Status answers an owner-app Worker writes for its own refusals (the front door's and its service
 * entrypoint's, before the object's transcoder), built from the app's API domain and reason table. The table is the
 * app's (its reasons.ts), over the shared entries of COMMON_REASONS; `localize` is the same function the app gives its
 * transcoder, so a refusal reads the same whichever side wrote it.
 */
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import type { Transcoded } from '@ziyixi/proto/http-transcoder';
import { decodePageToken, PageTokenError, type PageParameters } from '@ziyixi/proto/page-token';
import type { JsonValue } from '@ziyixi/proto/protobuf';
import { statusBody, RpcError, Code } from '@ziyixi/proto/rpc-status';

/** A reason's user-facing copy (google.rpc.LocalizedMessage). */
export interface LocalizedMessage {
  locale: string;
  message: string;
}

/** A reason of an owner API: its code, its developer message and its zh-CN copy. */
export interface ReasonEntry {
  readonly code: Code;
  readonly message: string;
  readonly zh: string;
}

const entry = (code: Code, message: string, zh: string): ReasonEntry => ({ code, message, zh });

/**
 * The reasons every owner API shares (common.errors.v1), which an app's table spreads first: `{ ...COMMON_REASONS,
 * <its own> }`. An app that names what was not found overrides NOT_FOUND.
 */
export const COMMON_REASONS: Readonly<Record<Exclude<keyof typeof CommonReason, 'UNSPECIFIED'>, ReasonEntry>> = {
  BAD_REQUEST: entry(Code.INVALID_ARGUMENT, 'the request is not valid', '请求内容不正确'),
  NOT_FOUND: entry(Code.NOT_FOUND, 'no such resource', '找不到这一项'),
  METHOD_NOT_ALLOWED: entry(Code.UNIMPLEMENTED, 'this method is not allowed on this path', '不支持该请求方法'),
  INTERNAL: entry(Code.INTERNAL, 'internal error', '服务出错了，请稍后刷新页面'),
  UNAVAILABLE: entry(Code.UNAVAILABLE, 'the service is unavailable; repeat the request', '服务暂时不可用，请稍后再试'),
  UNAUTHORIZED: entry(Code.UNAUTHENTICATED, 'no valid Cloudflare Access login for the owner', '未登录或凭据无效'),
  CSRF_FAILED: entry(
    Code.PERMISSION_DENIED,
    'the Origin, the X-CSRF-Token header or the media type is not valid',
    '请求来源或格式无效，请刷新页面后重试',
  ),
  ACCESS_NOT_CONFIGURED: entry(Code.UNAVAILABLE, 'the Access settings are incomplete', 'Cloudflare Access 配置不完整'),
  NOT_CONFIGURED: entry(Code.UNAVAILABLE, 'a required secret is missing', '服务缺少必需的密钥配置'),
  OWNER_ONLY: entry(
    Code.PERMISSION_DENIED,
    'only the owner in person may call this method',
    '这一步只有本人登录后才能做',
  ),
};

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
    const found = Object.hasOwn(reasons, reason) ? reasons[reason] : undefined;
    return found === undefined ? undefined : { locale: 'zh-CN', message: found.zh };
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

/** Decode a list cursor, keeping its shape check and BAD_REQUEST response with the calling app. */
export function cursorOf<T>(
  bad: (message: string) => never,
  token: string,
  parameters: PageParameters,
  read: (cursor: JsonValue) => T | null,
): T | null {
  if (token === '') return null;
  try {
    return read(decodePageToken(token, parameters)) ?? bad('page_token is not valid');
  } catch (error) {
    if (error instanceof PageTokenError) bad('page_token is not valid');
    throw error;
  }
}

/** Preserve the transcoder's response, including its own localized 404 and HEAD handling. */
export function ownerResponse(
  result: Transcoded | null,
  api: Pick<StatusResponses, 'errorResponse'>,
  notFound: { readonly code: Code; readonly message: string },
  requestId: string,
  head: boolean,
): Response {
  if (result === null)
    return api.errorResponse(new RpcError(notFound.code, 'NOT_FOUND', notFound.message), requestId, head);
  if (result.error !== undefined) {
    // Log only the request ID, status and reason.
    console.log(JSON.stringify({ request_id: requestId, status: result.response.status, reason: result.error.reason }));
  }
  return result.response;
}

/**
 * The owner surface (docs/design.md §6, docs/design-v2.md §5): Access (edge-auth) on every path except /health, then
 *
 * - /api/v1/*: the owner API, DashboardUiService (proto/dashboard/ui/v1) and Home's own backup, common.backup.v1's
 *   BackupService, each served by the shared transcoder with the handlers of api.ts; every method but GET also needs the same-origin Origin, a nonempty X-CSRF-Token header and the
 *   JSON media type (the transcoder's `authorize` hook runs before the body is read);
 * - GET /api/csrf: static compatibility token `1`, without a cookie, for tabs still running a UI that fetched a token
 *   first (transport, not part of the service; until 2026-11-02, with the routes below);
 * - the routes of the UI before dashboard.ui.v1 (/api/v2/home, ...): 410 with RELOAD_MESSAGE in their old error
 *   envelope, under the code `not_found` (LEGACY_RELOAD_CODE: the old UI shows a message only for the codes it knows,
 *   LEGACY_CODES), so a tab still running the old UI tells the owner to reload (until 2026-11-02, then NOT_FOUND like
 *   any other path);
 * - everything else: the UI's static assets (GET and HEAD).
 *
 * Errors are google.rpc.Status bodies (proto/dashboard/ui/v1/errors.proto, common/errors/v1/errors.proto), logged as
 * one line with the request ID, status and reason only (and, for a refused Access token, which check refused it). A page
 * load whose token this Worker refuses gets edge-auth's re-login instead (packages/edge-auth/SPEC.md §5.6): Access logs
 * in again, and only a second refusal within two minutes shows a page, never the JSON. A failed dependency (HomeState, Access's keys) is
 * UNAVAILABLE, which the UI may repeat; anything else unexpected is a bug, INTERNAL. Private headers on every
 * response. Workers Free gives this handler 10 ms of CPU, so it never reads more than a 2 KiB body (a chunked upload
 * is cut off after 2 KiB) and never decodes a view: HomeState serializes each one once (api.ts).
 */
import {
  STRICT_CSP,
  accessRelogin,
  createAccessVerifier,
  OWNER_APP_JWKS_REFRESH_COOLDOWN_MS,
  OWNER_APP_JWKS_TTL_MS,
  OWNER_APP_NBF_LEEWAY_SECONDS,
  ownerAppPolicy,
  verifyCsrf,
  withPrivateHeaders,
  type AccessFailureDetail,
  type AccessPolicy,
  type AccessRefusal,
} from '@ziyixi/edge-auth';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { HttpTranscoder, type RouteInfo, type TranscoderOptions } from '@ziyixi/proto/http-transcoder';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { backupHandlers, dashboardError, handlers, isReason, REASONS, type ApiContext } from './api.ts';
import type { CsrfResponse, HealthResponse, LegacyApiError } from './api-types.ts';
import { buildSha, devNow, publicHost } from './config.ts';
import type { Env } from './env.ts';
import { homeCatalog, joinPrivateCatalog, PRIVATE_CATALOG_ERROR } from './private-catalog.ts';

/**
 * The largest request body: 1 KiB until the passkey ceremonies, whose answers are base64url bytes within passkeys.ts'
 * bounds (FinishPasskeyRegistration at most about 1.8 KiB).
 */
export const MAX_BODY_BYTES = 2048;
/** Access signing keys are cached for 10 minutes (the SPEC's stricter default; Todofy uses 1 h). */
// The owner-app preset of packages/edge-auth (SPEC §5.4: these are the dashboard's parameters).
export const JWKS_TTL_MS = OWNER_APP_JWKS_TTL_MS;
export const JWKS_REFRESH_COOLDOWN_MS = OWNER_APP_JWKS_REFRESH_COOLDOWN_MS;
export const NBF_LEEWAY_SECONDS = OWNER_APP_NBF_LEEWAY_SECONDS;
/** ErrorInfo.domain: the API's name (DashboardUiService's default_host), whatever host serves it. */
export const API_DOMAIN = 'home.ziyixi.science';
export const API_PREFIX = '/api/v1/';
/** The old UI's reload answer on its retired paths (one release, until 2026-11-02). */
export const RELOAD_MESSAGE = '个人控制台已更新，请刷新页面';
/**
 * The error codes the UI before dashboard.ui.v1 knows (its ApiErrorCode, frozen: that client no longer changes). Its
 * readError shows the envelope's message only for these; any other code becomes its generic "unrecognized response
 * (HTTP n)" error, so every legacy answer must carry one of them (test/http.test.ts runs that client's logic).
 */
export const LEGACY_CODES: readonly string[] = [
  'unauthorized',
  'access_not_configured',
  'not_configured',
  'csrf_failed',
  'bad_request',
  'not_found',
  'method_not_allowed',
  'canary_active',
  'canary_disabled',
  'canary_limit',
  'unavailable',
];
/**
 * The code of the 410 reload answer. The dashboard's old client would hide RELOAD_MESSAGE behind a code it does not
 * know (such as `reload_required`), so the answer uses the nearest code it knows (the path is gone) and keeps HTTP 410. The Worker's log line still names the reason RELOAD_REQUIRED.
 */
export const LEGACY_RELOAD_CODE = 'not_found';
const IMMUTABLE = 'private, max-age=31536000, immutable';
const NO_STORE = { 'cache-control': 'no-store' } as const;

interface Context {
  readonly request: Request;
  readonly env: Env;
  readonly url: URL;
  readonly requestId: string;
}

/** The context of an authenticated request: the transcoder's and every handler's. */
interface OwnerContext extends Context, ApiContext {
  readonly owner: string;
  readonly bypassed: boolean;
}

export function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---- Access ---------------------------------------------------------------------------------------

/** One verifier per isolate: it owns the per-issuer key cache. */
const verifier = createAccessVerifier();

export function accessPolicy(env: Env): AccessPolicy {
  return ownerAppPolicy(env);
}

/** A missing or refused Access token: UNAUTHORIZED, or for a page load the re-login of edge-auth (SPEC.md §5.6). */
class AccessRefused extends Error {
  readonly refusal: AccessRefusal;

  constructor(refusal: AccessRefusal) {
    super('access refused');
    this.refusal = refusal;
  }
}

async function authenticate(ctx: Context): Promise<OwnerContext> {
  const result = await verifier.verify(ctx.request, accessPolicy(ctx.env));
  if (result.ok) {
    // A request Access verified never reads DEV_NOW, and an enabled bypass refuses every non-loopback request, so a
    // stray DEV_NOW cannot move a production request's clock.
    return { ...ctx, owner: result.owner, bypassed: result.bypassed, at: result.bypassed ? devNow(ctx.env) : null };
  }
  switch (result.failure) {
    case 'not_configured':
    case 'dev_bypass_refused':
      throw dashboardError('ACCESS_NOT_CONFIGURED');
    case 'keys_unavailable':
      throw dashboardError('UNAVAILABLE');
    case 'missing_token':
    case 'invalid_token':
      throw new AccessRefused(result);
  }
}

// ---- CSRF -----------------------------------------------------------------------------------------

function allowedOrigins(ctx: OwnerContext): string[] {
  const host = publicHost(ctx.env);
  const origins = host === null ? [] : [`https://${host}`];
  // The loopback dev server is plain HTTP on its own port.
  if (ctx.bypassed) origins.push(ctx.url.origin.toLowerCase());
  return origins;
}

/** The transcoder's authorize hook: a mutation needs Origin and a custom header and JSON media type before body parsing. */
async function authorize(request: Request, route: RouteInfo, ctx: OwnerContext): Promise<void> {
  if (route.safe) return;
  const result = await verifyCsrf(request, { allowedOrigins: allowedOrigins(ctx) });
  if (!result.ok) throw dashboardError('CSRF_FAILED');
}

function csrfResponse(): Response {
  const body: CsrfResponse = { token: '1' };
  return Response.json(body, { headers: NO_STORE });
}

// ---- routes ---------------------------------------------------------------------------------------

/** Both services' options: one host, one set of gates and one copy of every reason. */
const API_OPTIONS: TranscoderOptions<OwnerContext> = {
  domain: API_DOMAIN,
  maxBodyBytes: MAX_BODY_BYTES,
  authorize,
  localize: (reason) =>
    isReason(reason)
      ? { locale: 'zh-CN', message: REASONS[reason].zh }
      : reason === PRIVATE_CATALOG_ERROR
        ? { locale: 'zh-CN', message: '私人服务清单配置无效，请检查 PRIVATE_CATALOG' }
        : undefined,
  // A bug (api.ts wraps its HomeState calls as UNAVAILABLE itself): never answered as retryable.
  onUnexpected: () => dashboardError('INTERNAL'),
};

/**
 * Built at global scope: the route table is read from the descriptors during startup, outside any request. Home's own
 * backup is common.backup.v1's BackupService (proto/README.md), served beside DashboardUiService under the same prefix.
 */
const api = new HttpTranscoder(DashboardUiService, handlers, API_OPTIONS);
const backupApi = new HttpTranscoder(BackupService, backupHandlers, API_OPTIONS);

function methodNotAllowed(allow: string): RpcError {
  return dashboardError('METHOD_NOT_ALLOWED', { allow });
}

/** A path of the UI's API before dashboard.ui.v1 (/api/v2/..., anything under /api but /api/v1 and /api/csrf). */
export function legacyApi(pathname: string): boolean {
  return (
    pathname === '/api' ||
    (pathname.startsWith('/api/') &&
      !pathname.startsWith(API_PREFIX) &&
      pathname !== '/api/v1' &&
      pathname !== '/api/csrf')
  );
}

/** A reason as an old-UI code: its lower-case name when the old UI knows it, else `unavailable` (INTERNAL). */
export function legacyCode(reason: string): string {
  const code = reason.toLowerCase();
  return LEGACY_CODES.includes(code) ? code : 'unavailable';
}

/** The old UI's error envelope, {error: {code, message, request_id}}, for the paths it still calls. */
function legacyError(ctx: Context, status: number, code: string, message: string): Response {
  const body: LegacyApiError = { error: { code, message, request_id: ctx.requestId } };
  return Response.json(body, { status, headers: NO_STORE });
}

interface Routed {
  readonly response: Response;
  readonly asset: boolean;
  readonly reason?: string | undefined;
  /** Which Access check refused the token (an UNAUTHORIZED answer only). */
  readonly detail?: AccessFailureDetail | undefined;
}

async function route(base: Context): Promise<Routed> {
  const { request, url, env } = base;
  const head = request.method === 'HEAD';
  const fail = (error: RpcError): Routed => ({
    response: api.errorResponse(error, base.requestId, head),
    asset: false,
    reason: error.reason,
  });
  if (url.pathname === '/health') {
    if (request.method !== 'GET' && !head) return fail(methodNotAllowed('GET, HEAD'));
    const body: HealthResponse = { service: 'home', status: 'ok', build: buildSha(env) };
    return { response: Response.json(body, { headers: NO_STORE }), asset: false };
  }
  let ctx: OwnerContext;
  try {
    ctx = await authenticate(base);
  } catch (error) {
    const detail = error instanceof AccessRefused ? error.refusal.detail : undefined;
    if (error instanceof AccessRefused) {
      // A page load Access let through but this check refused: Access logs in again instead of a JSON page.
      const relogin = accessRelogin(request, error.refusal, base.requestId);
      if (relogin !== null) return { response: relogin, asset: false, reason: 'UNAUTHORIZED', detail };
    }
    // edge-auth reports a failed key fetch as `keys_unavailable` (UNAVAILABLE): anything it throws is a bug.
    const rpc =
      error instanceof AccessRefused
        ? dashboardError('UNAUTHORIZED')
        : error instanceof RpcError
          ? error
          : dashboardError('INTERNAL');
    if (legacyApi(url.pathname)) {
      const message = isReason(rpc.reason) ? REASONS[rpc.reason].zh : REASONS.UNAVAILABLE.zh;
      return {
        response: legacyError(base, rpc.httpStatus, legacyCode(rpc.reason), message),
        asset: false,
        reason: rpc.reason,
        detail,
      };
    }
    return { ...fail(rpc), detail };
  }
  if (legacyApi(url.pathname)) {
    return {
      response: legacyError(ctx, 410, LEGACY_RELOAD_CODE, RELOAD_MESSAGE),
      asset: false,
      reason: 'RELOAD_REQUIRED',
    };
  }
  if (url.pathname === '/api/csrf') {
    // GET only, as before; the static token needs no key and sets no cookie.
    if (request.method !== 'GET') return fail(methodNotAllowed('GET'));
    return { response: csrfResponse(), asset: false };
  }
  if (url.pathname === '/api/v1' || url.pathname.startsWith(API_PREFIX)) {
    try {
      homeCatalog(joinPrivateCatalog(env));
    } catch {
      return fail(
        new RpcError(
          Code.FAILED_PRECONDITION,
          PRIVATE_CATALOG_ERROR,
          'private service catalog configuration is invalid; check PRIVATE_CATALOG',
        ),
      );
    }
    const result =
      (await backupApi.handle(request, ctx, ctx.requestId)) ?? (await api.handle(request, ctx, ctx.requestId));
    if (result === null) return fail(dashboardError('NOT_FOUND'));
    return { response: result.response, asset: false, reason: result.error?.reason };
  }
  if (request.method !== 'GET' && !head) return fail(methodNotAllowed('GET, HEAD'));
  return { response: await env.ASSETS.fetch(request), asset: url.pathname.startsWith('/assets/') };
}

function finalize(response: Response, asset: boolean): Response {
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const cacheable = asset && response.status === 200 && mediaType !== 'text/html';
  return withPrivateHeaders(response, cacheable ? { csp: STRICT_CSP, cacheControl: IMMUTABLE } : { csp: STRICT_CSP });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const ctx: Context = { request, env, url: new URL(request.url), requestId: newRequestId() };
  let result: Routed;
  try {
    result = await route(ctx);
  } catch {
    // Anything that escaped the routes (an asset fetch that threw): unavailable, as before.
    const error = dashboardError('UNAVAILABLE');
    result = {
      response: api.errorResponse(error, ctx.requestId, request.method === 'HEAD'),
      asset: false,
      reason: error.reason,
    };
  }
  if (result.reason !== undefined) {
    // One line per refused request: the request ID, status and reason only (never a path, query or body), plus which
    // Access check refused a token (a fixed code such as `expired`, never a claim).
    const line = { request_id: ctx.requestId, status: result.response.status, reason: result.reason };
    console.log(JSON.stringify(result.detail === undefined ? line : { ...line, detail: result.detail }));
  }
  // An answer given on the headers alone leaves the upload unread: discard it.
  if (request.body !== null && !request.body.locked) await request.body.cancel();
  return finalize(result.response, result.asset);
}

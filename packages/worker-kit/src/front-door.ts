/**
 * The front door of an owner-app Worker whose owner API is answered by one Durable Object (Mailsort, Watch, Recall).
 * The whole host is behind Cloudflare Access, and the Worker verifies the owner's Access JWT itself on every path but
 * /health and the app's own pre-login paths:
 *
 * - `beforeLogin` paths (machine routes with their own credentials), when the app has them;
 * - GET /health: the service and the build, without data;
 * - the owner's login (edge-auth, the app's policy): a page load Access let through but this check refused gets the
 *   re-login answer (edge-auth SPEC.md §5.6), any other refusal the app's UNAUTHORIZED, UNAVAILABLE (keys unavailable)
 *   or ACCESS_NOT_CONFIGURED Status;
 * - GET /api/csrf: static compatibility token `1`, without a cookie;
 * - the API's mixin resources outside its prefix (common.backup.v1's `/api/v1/backupStatus` for an API on `/api/v2/`),
 *   when the app has them: as the API below, ahead of the `owner` paths (a retired version's prefix may hold them);
 * - `owner` paths (a retired API version, an OAuth callback), when the app has them;
 * - the API (`/api/v1` or `/api/v1/*`, the app's prefix): every method but GET, HEAD and OPTIONS needs the same-origin
 *   Origin, the custom CSRF header and JSON media type and a body within the limit, checked here before the body is
 *   read; the request then goes to the object with the request ID, whose transcoder answers it (passed on as it is).
 *   This handler stays thin (Workers Free: 10 ms of CPU): the JWT, the CSRF token and one call to the object;
 * - any other /api path: NOT_FOUND;
 * - POST /__dev/clock?now=<ms> and /__dev/step?now=<ms> when the app has `devClock`, the dev bypass let the request in
 *   and the app's DEV_MANUAL_ALARMS is on (local development and smoke tests; production sets neither);
 * - everything else (GET and HEAD): the UI's static files, through the single-page fallback.
 *
 * Every response carries the private headers (no-store, nosniff, no referrer, never framed, the strict CSP); hashed
 * files under /assets/ are cacheable. A refusal is the app's google.rpc.Status body and one log line with the request
 * ID, status and reason only, never a path, query, token or body.
 */
import { STRICT_CSP, accessRelogin, withPrivateHeaders, type OwnerAuthentication } from '@ziyixi/edge-auth';
import { RpcError, type Code } from '@ziyixi/proto/rpc-status';

/** The reasons the front door answers itself (common/errors/v1; every owner API's reason table holds them). */
export type FrontDoorReason =
  | 'UNAUTHORIZED'
  | 'ACCESS_NOT_CONFIGURED'
  | 'CSRF_FAILED'
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'UNAVAILABLE';

export const IMMUTABLE = 'private, max-age=31536000, immutable';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** A request ID: 16 lowercase hex characters. */
export function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The answer to one request, before the private headers. */
export interface Routed {
  readonly response: Response;
  /** A hashed static file (cacheable). */
  readonly asset?: boolean;
  /** The refusal's reason, for the log line. */
  readonly reason?: string | undefined;
}

/** One request, as the app's own routes see it. */
export interface RouteContext<E> {
  readonly request: Request;
  readonly env: E;
  readonly url: URL;
  readonly requestId: string;
  readonly head: boolean;
  /** The refusal of `error`, in the app's Status. */
  readonly fail: (error: RpcError) => Routed;
  /** 405 METHOD_NOT_ALLOWED with the Allow header. */
  readonly methodNotAllowed: (allow: string) => Routed;
}

/** An owner path's context: the login passed. */
export interface OwnerRouteContext<E> extends RouteContext<E> {
  readonly bypassed: boolean;
}

/** What the development clock calls on the object. */
export interface DevClock {
  readonly setClock: (now: number) => PromiseLike<unknown>;
  readonly step: (now: number) => PromiseLike<unknown>;
}

/** Whatever answers a forwarded request: the object's stub. */
export interface FetchTarget {
  readonly fetch: (request: Request) => Promise<Response>;
}

export interface FrontDoorOptions<E> {
  /** GET /health's `service`. */
  readonly service: string;
  readonly build: (env: E) => string;
  /** The owner checks (edge-auth's owner-app preset, or the app's own policy with the same shape). */
  readonly authenticate: (request: Request, env: E) => Promise<OwnerAuthentication>;
  readonly checkCsrf: (request: Request, env: E, bypassed: boolean) => Promise<'ok' | 'failed'>;
  /** The code and developer message of each front-door reason: the app's reason table. */
  readonly reasons: Readonly<Record<FrontDoorReason, { readonly code: Code; readonly message: string }>>;
  /** The app's Status response for a refusal. */
  readonly errorResponse: (error: RpcError, requestId: string, head: boolean) => Response;
  readonly api: {
    /** The API's path prefix with its trailing slash, e.g. `/api/v2/`; the path without the slash is the API's too. */
    readonly prefix: string;
    readonly maxBodyBytes: number;
    /** The object that answers the API. */
    readonly target: (env: E) => FetchTarget;
    /** The header that carries the request ID to the object. */
    readonly requestIdHeader: string;
    /** Headers the object must never receive from outside (removed before forwarding). */
    readonly dropHeaders?: readonly string[];
    /**
     * Resources of a mixin the object serves outside the prefix, e.g. `/api/v1/backupStatus`: the path and its custom
     * methods (`/api/v1/backupStatus:restoreBackup`) are the API's too, checked and forwarded the same way.
     */
    readonly mixins?: readonly string[];
  };
  /** The app's files: its assets binding, or one that rewrites its pages (`@ziyixi/ui-shell/inject` shellAssets). */
  readonly assets: (env: E) => { fetch(request: Request): Promise<Response> };
  /** Paths answered before the owner login; undefined when the path is not theirs. */
  readonly beforeLogin?: (context: RouteContext<E>) => Promise<Routed | undefined>;
  /** Owner paths answered before the API; undefined when the path is not theirs. */
  readonly owner?: (context: OwnerRouteContext<E>) => Promise<Routed | undefined>;
  /** The Content-Security-Policy of every answer; STRICT_CSP without it. */
  readonly csp?: string;
  /** The object's development clock, or null when the app's DEV_MANUAL_ALARMS is off. */
  readonly devClock?: (env: E) => DevClock | null;
}

/** The RpcError of a front-door reason. */
export function frontDoorError<E>(
  options: Pick<FrontDoorOptions<E>, 'reasons'>,
  reason: FrontDoorReason,
  init: { readonly message?: string; readonly httpStatus?: number; readonly headers?: Record<string, string> } = {},
): RpcError {
  const { code, message } = options.reasons[reason];
  return new RpcError(code, reason, init.message ?? message, {
    ...(init.httpStatus === undefined ? {} : { httpStatus: init.httpStatus }),
    ...(init.headers === undefined ? {} : { headers: init.headers }),
  });
}

/** The API request forwarded to the object, with the request ID and without the dropped headers. */
async function forward<E>(
  options: FrontDoorOptions<E>,
  request: Request,
  env: E,
  requestId: string,
): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of options.api.dropHeaders ?? []) headers.delete(name);
  headers.set(options.api.requestIdHeader, requestId);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const forwarded = new Request(request.url, {
    method: request.method,
    headers,
    ...(hasBody ? { body: await request.arrayBuffer() } : {}),
  });
  return options.api.target(env).fetch(forwarded);
}

async function devControl(clock: DevClock, request: Request, url: URL): Promise<Response> {
  if (request.method !== 'POST') return new Response('POST only\n', { status: 405 });
  const now = Number(url.searchParams.get('now') ?? '');
  if (!Number.isSafeInteger(now) || now <= 0) return new Response('now=<epoch ms>\n', { status: 400 });
  if (url.pathname === '/__dev/clock') {
    await clock.setClock(now);
    return Response.json({ clock: now });
  }
  if (url.pathname === '/__dev/step') return Response.json(await clock.step(now));
  return new Response('not found\n', { status: 404 });
}

type Refuse = (reason: FrontDoorReason, message?: string) => Routed;

function refuser<E>(options: FrontDoorOptions<E>, context: RouteContext<E>): Refuse {
  return (reason, message) => context.fail(frontDoorError(options, reason, message === undefined ? {} : { message }));
}

async function route<E>(options: FrontDoorOptions<E>, context: RouteContext<E>): Promise<Routed> {
  const { request, env, url, requestId, head, methodNotAllowed } = context;
  const refuse = refuser(options, context);
  const early = await options.beforeLogin?.(context);
  if (early !== undefined) return early;
  if (url.pathname === '/health') {
    if (request.method !== 'GET' && !head) return methodNotAllowed('GET, HEAD');
    return { response: Response.json({ service: options.service, status: 'ok', build: options.build(env) }) };
  }
  const auth = await options.authenticate(request, env);
  if (!auth.ok) {
    if (auth.failure === 'missing_token' || auth.failure === 'invalid_token') {
      // A page load Access let through but this check refused: Access logs in again (edge-auth SPEC.md §5.6).
      const relogin = accessRelogin(request, auth, requestId);
      return relogin === null ? refuse('UNAUTHORIZED') : { response: relogin, reason: 'UNAUTHORIZED' };
    }
    return refuse(auth.failure === 'keys_unavailable' ? 'UNAVAILABLE' : 'ACCESS_NOT_CONFIGURED');
  }
  if (url.pathname === '/api/csrf') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return { response: Response.json({ token: '1' }) };
  }
  if (options.api.mixins?.some((path) => url.pathname === path || url.pathname.startsWith(`${path}:`)) === true)
    return api(options, context, auth.bypassed);
  const owned = await options.owner?.({ ...context, bypassed: auth.bypassed });
  if (owned !== undefined) return owned;
  return afterOwner(options, context, auth.bypassed);
}

/** The owner API, the dev controls and the static assets, after the app's own routes passed. */
async function afterOwner<E>(
  options: FrontDoorOptions<E>,
  context: RouteContext<E>,
  bypassed: boolean,
): Promise<Routed> {
  const { request, env, url, head, methodNotAllowed } = context;
  const { prefix } = options.api;
  if (url.pathname === prefix.slice(0, -1) || url.pathname.startsWith(prefix)) return api(options, context, bypassed);
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return refuser(options, context)('NOT_FOUND');
  if (url.pathname.startsWith('/__dev/') && bypassed) {
    const clock = options.devClock?.(env) ?? null;
    if (clock !== null) return { response: await devControl(clock, request, url) };
  }
  if (request.method !== 'GET' && !head) return methodNotAllowed('GET, HEAD');
  return { response: await options.assets(env).fetch(request), asset: url.pathname.startsWith('/assets/') };
}

/** An owner API call: CSRF and the body size checked on a mutation, then forwarded to the object. */
async function api<E>(options: FrontDoorOptions<E>, context: RouteContext<E>, bypassed: boolean): Promise<Routed> {
  const { request, env, requestId } = context;
  const refuse = refuser(options, context);
  if (!SAFE.has(request.method)) {
    if ((await options.checkCsrf(request, env, bypassed)) === 'failed') return refuse('CSRF_FAILED');
    const length = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(length) && length > options.api.maxBodyBytes)
      return refuse('BAD_REQUEST', 'the request body is too large');
  }
  try {
    // The object logs its own refusals; its answer is passed on as it is.
    return { response: await forward(options, request, env, requestId) };
  } catch {
    return refuse('UNAVAILABLE');
  }
}

function finalize(response: Response, asset: boolean, csp: string): Response {
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const cacheable = asset && response.status === 200 && mediaType !== 'text/html';
  return withPrivateHeaders(response, cacheable ? { csp, cacheControl: IMMUTABLE } : { csp });
}

/** The Worker's fetch handler for these options. */
export function createFrontDoor<E>(options: FrontDoorOptions<E>): (request: Request, env: E) => Promise<Response> {
  return async (request, env) => {
    const url = new URL(request.url);
    const requestId = newRequestId();
    const head = request.method === 'HEAD';
    const fail = (error: RpcError): Routed => ({
      response: options.errorResponse(error, requestId, head),
      reason: error.reason,
    });
    const methodNotAllowed = (allow: string): Routed =>
      fail(frontDoorError(options, 'METHOD_NOT_ALLOWED', { httpStatus: 405, headers: { allow } }));
    let routed: Routed;
    try {
      routed = await route(options, { request, env, url, requestId, head, fail, methodNotAllowed });
    } catch {
      // The assets binding (or an app route) failed: unavailable, never a page.
      routed = fail(frontDoorError(options, 'UNAVAILABLE'));
    }
    if (routed.reason !== undefined) {
      // One line per refused request: the request ID, status and reason only (never a path, query, token or body).
      console.log(JSON.stringify({ request_id: requestId, status: routed.response.status, reason: routed.reason }));
    }
    if (request.body !== null && !request.body.locked) await request.body.cancel();
    return finalize(routed.response, routed.asset === true, options.csp ?? STRICT_CSP);
  };
}

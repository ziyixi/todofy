/**
 * A whole owner app from its proto: the app gives the service it implements, one handler for each rpc and its pages; this
 * gives the Worker's fetch. The front door (front-door.ts) keeps the order every owner app has: /health, the Access
 * login, Origin and CSRF of a mutation, the body limit, the API, the pages, the private headers, one log line for each
 * refusal.
 *
 *   const service = ownerService<Env>({ app: 'demo', domain: 'demo.example.com', api: ownerApi(DemoUiService, handlers) });
 *   export default { fetch: service.fetch };
 *
 * An app whose data one Durable Object holds answers the API there: `api: { object: (env) => … }` in the Worker, and in
 * the object `objectApi` with the same options and the same handlers, which then get what the object gives them.
 */
import { createOwnerAppAuth, type OwnerAppSettings } from '@ziyixi/edge-auth';
import { HttpTranscoder, type ServiceHandlers, type Transcoded } from '@ziyixi/proto/http-transcoder';
import type { GenService, GenServiceMethods } from '@ziyixi/proto/protobuf';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { DependencyTimeout } from './dependency.ts';
import { createFrontDoor, newRequestId, type FetchTarget, type RouteContext, type Routed } from './front-door.ts';
import { COMMON_REASONS, ownerResponse, statusResponses, type ReasonEntry, type StatusResponses } from './status.ts';

/** The Worker variables of every such app; its own Env adds its bindings. */
export interface OwnerServiceEnv extends OwnerAppSettings {
  readonly PUBLIC_HOST?: string;
  readonly BUILD_SHA?: string;
}

/** What each handler gets besides its request message. The login has passed, and for a mutation Origin and CSRF. */
export interface OwnerCall<E> {
  /** The Worker's bindings and variables; inside a Durable Object, what the object gives its handlers. */
  readonly env: E;
  readonly request: Request;
  readonly requestId: string;
  /** The request's time (epoch milliseconds). */
  readonly now: number;
}

/** A call as the transcoder gets it: with the front door's checks of a mutation, where they are still to be made. */
interface CheckedCall<E> extends OwnerCall<E> {
  readonly authorize?: () => Promise<void>;
}

/** One proto service of an API: its answer to a call, or null for a path of another service. */
type Api<E> = (options: ApiOptions) => (call: CheckedCall<E>) => Promise<Transcoded | null>;

/** What the Worker and its object must agree on about the API. */
export interface OwnerApiOptions {
  /** ErrorInfo.domain of the API's errors: the app's public host. */
  readonly domain: string;
  /** The largest request body; 64 KiB without it. */
  readonly maxBodyBytes?: number;
  /** The app's own reasons, besides the common ones (common.errors.v1). */
  readonly reasons?: Readonly<Record<string, ReasonEntry>>;
}

interface ApiOptions {
  readonly domain: string;
  readonly maxBodyBytes: number;
  readonly status: StatusResponses;
}

/** A dependency that did not answer in time is worth another try; anything else a handler did not expect is a bug. */
function unexpected(error: unknown): RpcError {
  const reason = error instanceof DependencyTimeout ? 'UNAVAILABLE' : 'INTERNAL';
  return new RpcError(COMMON_REASONS[reason].code, reason, COMMON_REASONS[reason].message);
}

export interface ApiHooks<E> {
  /** Runs before every handler: an app that cannot answer now throws there. */
  readonly ready?: (call: OwnerCall<E>) => void;
  /** The refusal an error of the app's own modules means; undefined for one the kit is to judge. */
  readonly refusal?: (error: unknown) => RpcError | undefined;
}

/**
 * The API of an app: its proto service and what each rpc does. A handler throws an RpcError with one of the app's
 * reasons; a call it limits with `within` (dependency.ts) answers UNAVAILABLE by itself when the limit passes.
 */
export function ownerApi<S extends GenServiceMethods, E>(
  service: GenService<S>,
  handlers: ServiceHandlers<S, OwnerCall<E>>,
  { ready, refusal }: ApiHooks<E> = {},
): Api<E> {
  return ({ domain, maxBodyBytes, status }) => {
    const transcoder = new HttpTranscoder<S, CheckedCall<E>>(service, handlers, {
      domain,
      maxBodyBytes,
      // The front door has checked the login. Origin and CSRF of a mutation are checked before its body is read: here, or
      // by the front door of an API that a Durable Object answers.
      authorize: async (_request, route, call) => {
        if (!route.safe) await call.authorize?.();
        ready?.(call);
      },
      localize: status.localize,
      onUnexpected: (error) => refusal?.(error) ?? unexpected(error),
    });
    return (call) => transcoder.handle(call.request, call, call.requestId);
  };
}

/** The header that carries the request ID to the object. */
export const REQUEST_ID = 'x-request-id';
const MAX_BODY_BYTES = 64 * 1024;

function answering<E>(options: OwnerApiOptions, apis: readonly Api<E>[]) {
  const { domain, maxBodyBytes = MAX_BODY_BYTES } = options;
  const status = statusResponses(domain, { ...COMMON_REASONS, ...options.reasons });
  const services = apis.map((api) => api({ domain, maxBodyBytes, status }));
  const notFound = { ...COMMON_REASONS, ...options.reasons }.NOT_FOUND;
  /** The answer, null for a path of no service. */
  const answer = async (call: Omit<CheckedCall<E>, 'now'>): Promise<Response | null> => {
    for (const service of services) {
      const result = await service({ ...call, now: Date.now() });
      if (result !== null)
        return ownerResponse(result, status, notFound, call.requestId, call.request.method === 'HEAD');
    }
    return null;
  };
  return {
    answer,
    missing: (requestId: string, head: boolean) => ownerResponse(null, status, notFound, requestId, head),
  };
}

/**
 * The API inside the Durable Object that holds the app's data. Only the Worker's ownerService reaches the object's fetch,
 * after its checks. `S` is what the object gives its handlers as `call.env`.
 *
 *   const answer = objectApi<State>(API, ownerApi(DemoUiService, handlers));
 *   override fetch(request: Request) { return answer(request, this.state); }
 */
export function objectApi<S>(
  options: OwnerApiOptions,
  ...apis: readonly Api<S>[]
): (request: Request, state: S) => Promise<Response> {
  const { answer, missing } = answering(options, apis);
  return async (request, env) => {
    const requestId = request.headers.get(REQUEST_ID) ?? newRequestId();
    return (await answer({ env, request, requestId })) ?? missing(requestId, request.method === 'HEAD');
  };
}

export interface OwnerServiceOptions<E> extends OwnerApiOptions {
  /** The app's id, as /health names it. */
  readonly app: string;
  /** What answers the API: the services implemented here, or the Durable Object that answers it with `objectApi`. */
  readonly api?: Api<E> | readonly Api<E>[] | { readonly object: (env: E) => FetchTarget };
  /** The API's path prefix; `/api/v1/` without it. */
  readonly prefix?: string;
  /** Everything else: the web UI's files. */
  readonly pages: (env: E) => FetchTarget;
  /** Paths of other programs, which bring their own credential: answered before the login; undefined for any other. */
  readonly machine?: (context: RouteContext<E>) => Promise<Routed | undefined>;
  /** Owner paths outside the proto, such as a download: answered after the login; undefined for any other. */
  readonly owner?: (context: RouteContext<E>) => Promise<Routed | undefined>;
  /** The pages' Content-Security-Policy; edge-auth's STRICT_CSP without it. */
  readonly csp?: string;
}

export interface OwnerService<E> {
  readonly fetch: (request: Request, env: E) => Promise<Response>;
  /** The settings that keep every owner request from being verified, for the app's status; none when it can be. */
  readonly accessProblems: (env: E) => readonly string[];
}

/** The app's Worker. */
export function ownerService<E extends OwnerServiceEnv>(options: OwnerServiceOptions<E>): OwnerService<E> {
  const { api = [], app, domain, maxBodyBytes = MAX_BODY_BYTES, prefix = '/api/v1/' } = options;
  const owner = createOwnerAppAuth<E>((env) => env.PUBLIC_HOST ?? null);
  const reasons = { ...COMMON_REASONS, ...options.reasons };
  const { errorResponse } = statusResponses(domain, reasons);
  return {
    accessProblems: owner.problems,
    fetch: createFrontDoor<E>({
      service: app,
      build: (env) => env.BUILD_SHA ?? 'dev',
      authenticate: owner.authenticate,
      checkCsrf: owner.checkCsrf,
      reasons,
      errorResponse,
      beforeLogin: async (context) => {
        const { url, env } = context;
        // Another host's request is nobody's, unless local development answers on the loopback.
        if (env.DEV_AUTH_BYPASS === 'true' || (url.protocol === 'https:' && url.host === env.PUBLIC_HOST))
          return options.machine?.(context);
        return { response: new Response('Not found', { status: 404 }) };
      },
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.csp === undefined ? {} : { csp: options.csp }),
      api:
        'object' in api
          ? { prefix, maxBodyBytes, target: api.object, requestIdHeader: REQUEST_ID }
          : { prefix, answer: answering<E>(options, typeof api === 'function' ? [api] : api).answer },
      assets: options.pages,
    }),
  };
}

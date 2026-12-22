/**
 * An owner API for another Worker of the account: the entrypoint an app exports beside its page's front door, such as for
 * the owner's assistant (tools/assistant). It has no address; the binding is the credential, and its `props.access` says
 * what it opens: "read" every GET, "read-write" every method, anything else nothing.
 *
 *   export const DemoApi = apiEntrypoint<Env>({ ...API, object: demoState });
 *
 * For an app whose API a Durable Object answers with `objectApi` (owner-service.ts). Its own module, because it imports
 * `cloudflare:workers`: the rest of the package loads in Node.
 */
import { withPrivateHeaders } from '@ziyixi/edge-auth';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { isMixin, newRequestId, type FetchTarget, type RouteContext, type Routed } from './front-door.ts';
import { REQUEST_ID, type OwnerApiOptions } from './owner-service.ts';
import { COMMON_REASONS, statusResponses } from './status.ts';

export interface ApiEntrypointOptions<E> extends OwnerApiOptions {
  /** The object that answers the API. */
  readonly object: (env: E) => FetchTarget;
  /** The API's path prefix; `/api/v1/` without it. */
  readonly prefix?: string;
  /** Resources of the shared services outside the prefix, as the front door has them (front-door.ts). */
  readonly mixins?: readonly string[];
  /** The header the object reads the request ID from; objectApi's without it. */
  readonly requestIdHeader?: string;
  /** The page's paths outside the API, such as its files, as the front door has them; undefined for any other. */
  readonly owner?: (context: RouteContext<E>) => Promise<Routed | undefined>;
}

interface AccessProps {
  readonly access?: unknown;
}

type ApiEntrypoint<E> = new (
  ctx: ExecutionContext,
  env: E,
) => WorkerEntrypoint<E, AccessProps> & { fetch(request: Request): Promise<Response> };

export function apiEntrypoint<E>(options: ApiEntrypointOptions<E>): ApiEntrypoint<E> {
  const { domain, mixins, object, owner, prefix = '/api/v1/', requestIdHeader = REQUEST_ID } = options;
  const { errorResponse } = statusResponses(domain, { ...COMMON_REASONS, ...options.reasons });
  const refusal = (reason: keyof typeof COMMON_REASONS, message = COMMON_REASONS[reason].message): RpcError =>
    new RpcError(COMMON_REASONS[reason].code, reason, message);
  const notAllowed = (allow: string, message?: string): RpcError => {
    const entry = COMMON_REASONS.METHOD_NOT_ALLOWED;
    const init = { httpStatus: 405, headers: { allow } };
    return new RpcError(entry.code, 'METHOD_NOT_ALLOWED', message ?? entry.message, init);
  };
  const refusalOf = (access: unknown, { method }: Request): RpcError | null => {
    if (access !== 'read' && access !== 'read-write') return refusal('UNAUTHORIZED', 'the binding opens nothing');
    return access === 'read' && method !== 'GET' ? notAllowed('GET', 'the binding opens reads only') : null;
  };
  const answered = async (request: Request, env: E, requestId: string): Promise<Response> => {
    const url = new URL(request.url);
    const fail = (error: RpcError): Routed => ({ response: errorResponse(error, requestId), reason: error.reason });
    const methodNotAllowed = (allow: string): Routed => fail(notAllowed(allow));
    const head = request.method === 'HEAD';
    const owned = await owner?.({ request, env, url, requestId, head, fail, methodNotAllowed, bound: true });
    if (owned !== undefined) return owned.response;
    if (!url.pathname.startsWith(prefix) && !isMixin(mixins, url.pathname))
      return errorResponse(refusal('NOT_FOUND'), requestId);
    const headers = new Headers(request.headers);
    headers.set(requestIdHeader, requestId);
    return object(env).fetch(new Request(request, { headers }));
  };

  return class extends WorkerEntrypoint<E, AccessProps> {
    override async fetch(request: Request): Promise<Response> {
      const requestId = newRequestId();
      const refused = refusalOf(this.ctx.props.access, request);
      if (refused !== null) return withPrivateHeaders(errorResponse(refused, requestId));
      try {
        return withPrivateHeaders(await answered(request, this.env, requestId));
      } catch {
        return withPrivateHeaders(errorResponse(refusal('UNAVAILABLE'), requestId));
      }
    }
  };
}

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
import { isMixin, newRequestId, type FetchTarget } from './front-door.ts';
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
}

interface AccessProps {
  readonly access?: unknown;
}

type ApiEntrypoint<E> = new (
  ctx: ExecutionContext,
  env: E,
) => WorkerEntrypoint<E, AccessProps> & { fetch(request: Request): Promise<Response> };

export function apiEntrypoint<E>(options: ApiEntrypointOptions<E>): ApiEntrypoint<E> {
  const { domain, mixins, object, prefix = '/api/v1/', requestIdHeader = REQUEST_ID } = options;
  const { errorResponse } = statusResponses(domain, { ...COMMON_REASONS, ...options.reasons });
  const refusal = (reason: keyof typeof COMMON_REASONS, message = COMMON_REASONS[reason].message): RpcError =>
    new RpcError(COMMON_REASONS[reason].code, reason, message);
  const refusalOf = (access: unknown, request: Request): RpcError | null => {
    if (access !== 'read' && access !== 'read-write') return refusal('UNAUTHORIZED', 'the binding opens nothing');
    if (access === 'read' && request.method !== 'GET')
      return refusal('METHOD_NOT_ALLOWED', 'the binding opens reads only');
    const { pathname } = new URL(request.url);
    return pathname.startsWith(prefix) || isMixin(mixins, pathname) ? null : refusal('NOT_FOUND');
  };

  return class extends WorkerEntrypoint<E, AccessProps> {
    override async fetch(request: Request): Promise<Response> {
      const requestId = newRequestId();
      const refused = refusalOf(this.ctx.props.access, request);
      if (refused !== null) return withPrivateHeaders(errorResponse(refused, requestId));
      const headers = new Headers(request.headers);
      headers.set(requestIdHeader, requestId);
      try {
        return withPrivateHeaders(await object(this.env).fetch(new Request(request, { headers })));
      } catch {
        return withPrivateHeaders(errorResponse(refusal('UNAVAILABLE'), requestId));
      }
    }
  };
}

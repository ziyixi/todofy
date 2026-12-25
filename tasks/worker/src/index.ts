import '@ziyixi/tracing/worker';
import { env, WorkerEntrypoint } from 'cloudflare:workers';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { ASSISTANT_METHODS, MCP_METHODS } from './binding-access.ts';
import { withLimits } from './dependencies.ts';
import { accountZone, type Env } from './env.ts';
import { api, ownerRequest, serviceRequest } from './http.ts';
import { warmUp } from './startup.ts';

// Once per isolate, in the global scope: TIME_ZONE is a plain var, which the global scope can read. A zone the runtime
// does not support fails the startup, so the deploy, instead of every request that reads the account's day.
void warmUp(accountZone(env as Env));

interface AccessProps {
  access?: unknown;
}
const forbidden = () =>
  api.errorResponse(
    new RpcError(Code.PERMISSION_DENIED, 'FORBIDDEN', 'This Tasks service operation is not permitted'),
    'binding',
  );
/**
 * Bindings grant read, read/write or the MCP method set (binding-access.ts) without depending on an application's
 * identity.
 */
export class TasksApi extends WorkerEntrypoint<Env, AccessProps> {
  override fetch(request: Request): Promise<Response> {
    const access = this.ctx.props.access;
    if (access === 'mcp') return serviceRequest(request, withLimits(this.env), this.ctx, MCP_METHODS);
    if (access !== 'read' && access !== 'read-write') return Promise.resolve(forbidden());
    if (access === 'read' && request.method !== 'GET') return Promise.resolve(forbidden());
    return serviceRequest(request, withLimits(this.env), this.ctx);
  }
}
/** Personal MCP's calls of the tools Tasks declares (../../assistant/tools.toml): those methods and no other. */
export class AssistantApi extends WorkerEntrypoint<Env, AccessProps> {
  override fetch(request: Request): Promise<Response> {
    if (this.ctx.props.access !== 'read-write') return Promise.resolve(forbidden());
    return serviceRequest(request, withLimits(this.env), this.ctx, ASSISTANT_METHODS);
  }
}
export default {
  fetch: (request, env, ctx) => ownerRequest(request, withLimits(env), ctx),
} satisfies ExportedHandler<Env>;

export { Ops } from './ops.ts';
export { TaskInbox } from './inbox.ts';
export { TaskJobs } from './jobs.ts';

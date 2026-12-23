import '@ziyixi/tracing/worker';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { forward, handleRequest, errorResponse } from './http.ts';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { Code, DOMAIN, RpcError } from './errors.ts';
import { PRIVATE_CALLER_APPS } from './catalog.ts';
import type { Env } from './types.ts';
export { RouterEngine } from './engine.ts';
export { Ops } from './ops.ts';

/** Binding props identify the caller, never caller-supplied JSON or HTTP headers. */
export class Inference extends WorkerEntrypoint<Env, { app?: string }> {
  override async fetch(request: Request): Promise<Response> {
    const app = this.ctx.props.app;
    if (!app || !['mailsort', 'todofy', 'books', 'flows', ...PRIVATE_CALLER_APPS].includes(app))
      return errorResponse(
        new RpcError(Code.PERMISSION_DENIED, 'CALLER_NOT_CONFIGURED', 'Model client is not configured.'),
      );
    return forward(request, this.env, app);
  }
}

/** The console's API for another Worker of the account: the entry programs call (tools/programs). */
export const ModelsApi = apiEntrypoint<Env>({
  domain: DOMAIN,
  prefix: '/api/model/v1/',
  object: (env) => ({ fetch: (request) => forward(request, env, 'console', true) }),
});

export default { fetch: handleRequest } satisfies ExportedHandler<Env>;

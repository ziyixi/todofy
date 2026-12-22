import '@ziyixi/tracing/worker';
import type { Env } from './env.ts';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { answerApi, DOMAIN, handleRequest } from './http.ts';
export { FleetState } from './state.ts';
export { Ops, VpsOps } from './ops.ts';

/** The page's API for another Worker of the account: the entry programs call (tools/programs). */
export const FleetApi = apiEntrypoint<Env>({
  domain: DOMAIN,
  object: (env) => ({ fetch: (request) => answerApi(request, env) }),
});

export default { fetch: handleRequest } satisfies ExportedHandler<Env>;

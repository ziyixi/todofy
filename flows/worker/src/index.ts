/**
 * Worker "flows" (../../docs/design.md): small cross-app flows defined in git, rendered and inspected on its page,
 * and executed by the single SQLite Durable Object FlowsState behind Access (@ziyixi/worker-kit owner-service).
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { ownerService } from '@ziyixi/worker-kit/owner-service';
import { flowsState, type Env } from './env.ts';
import { appStatus } from './ops-status.ts';
import { API } from './reasons.ts';

const service = ownerService<Env>({
  ...API,
  app: 'flows',
  api: { object: flowsState },
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

export const FlowsApi = apiEntrypoint<Env>({ ...API, object: flowsState });

export const Ops = opsEntrypoint<Env>({
  status: async (env) => {
    const report = await flowsState(env).report();
    return appStatus(
      { ...report, accessProblems: service.accessProblems(env), host: env.PUBLIC_HOST ?? null },
      Date.now(),
    );
  },
});

export { FlowsState } from './state.ts';

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;

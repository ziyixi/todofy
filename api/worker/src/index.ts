/**
 * Worker "api" (../../docs/design.md): whatever the owner can do on the pages of their apps, a program can do with a web
 * request. ApiState, the one SQLite Durable Object, holds the programs, each with a key of its own and what it may do.
 * The Worker finds the method a request calls in the catalog the build made (catalog.ts) and passes it to the app over a
 * service binding (call.ts); it holds no app's data and no app's rules.
 *
 * Two kinds of callers, which share nothing: programs, on the few addresses that lie outside Cloudflare Access and answer
 * to a key alone (programs.ts); the owner, on the page and its API behind the login (@ziyixi/worker-kit owner-service).
 *
 * `Ops` is Home's view of the app: its own configuration, two numbers and the backup.
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { ownerService } from '@ziyixi/worker-kit/owner-service';
import { apiState, type Env } from './env.ts';
import { appStatus } from './ops-status.ts';
import { programRoutes } from './programs.ts';
import { API } from './reasons.ts';

const service = ownerService<Env>({
  ...API,
  app: 'api',
  api: { object: apiState },
  machine: programRoutes,
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

export const Ops = opsEntrypoint<Env>({
  status: async (env) => {
    const report = await apiState(env).report();
    return appStatus(
      { ...report, accessProblems: service.accessProblems(env), host: env.PUBLIC_HOST ?? null },
      Date.now(),
    );
  },
});

export { ApiState } from './state.ts';

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;

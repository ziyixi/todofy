/**
 * ui: the component library's site for its owner. Static pages behind the owner's login (@ziyixi/worker-kit
 * owner-service), no API and no data; `Ops` is Home's view of the app's own configuration.
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { statelessStatus } from '@ziyixi/ops-kit/stateless';
import { shellAssets, type ShellAppsSource } from '@ziyixi/ui-shell/inject';
import { ownerService, type OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import { SIGNALS } from './signals.ts';

interface Env extends OwnerServiceEnv {
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher. */
  readonly SHELL?: ShellAppsSource;
}

const service = ownerService<Env>({
  app: 'ui',
  domain: 'ui.ziyixi.science',
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

export const Ops = opsEntrypoint<Env>({
  status: statelessStatus('ui', SIGNALS, { access_not_configured: service.accessProblems }),
});

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;

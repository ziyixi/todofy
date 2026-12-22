/**
 * Worker "money" (../../docs/design.md): where the owner's money comes from and goes. MoneyState, the one SQLite Durable
 * Object, holds the ledger and answers the owner's API behind the login (@ziyixi/worker-kit owner-service). The assistant
 * hands the ledger over through the private LedgerFeed entrypoint; the app itself fetches nothing.
 *
 * `Ops` is Home's view of the app: its own configuration, the feed's age and the backup, never an amount.
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { ownerService } from '@ziyixi/worker-kit/owner-service';
import { moneyState, type Env } from './env.ts';
import { appStatus } from './ops-status.ts';
import { API } from './reasons.ts';

const service = ownerService<Env>({
  ...API,
  app: 'money',
  api: { object: moneyState },
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

export const Ops = opsEntrypoint<Env>({
  status: async (env) => {
    const report = await moneyState(env).report();
    return appStatus({ ...report, access: await service.configured(env), host: env.PUBLIC_HOST ?? null }, Date.now());
  },
});

export { LedgerFeed } from './service.ts';
export { MoneyState } from './state.ts';

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;

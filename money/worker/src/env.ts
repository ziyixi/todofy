/** Bindings of the Worker "money" (../../wrangler.toml), besides the variables every owner app has. */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import type { MoneyState } from './state.ts';

export interface Env extends OwnerServiceEnv {
  /** The single SQLite-backed object "money-v1": the ledger, the days it was given and the feed's state. */
  readonly MONEY: DurableObjectNamespace<MoneyState>;
  /** The page's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket money-backups: the daily backup (backup.ts); none runs without it (local dev, tests). */
  readonly BACKUPS?: R2Bucket;
  /** Storage's BackupObjects, props {app: money, namespace: money-copies}: the backup's second copy (backup.ts). */
  readonly BACKUP_COPIES?: BackupObjects;
}

export const moneyState = (env: Env): DurableObjectStub<MoneyState> => env.MONEY.get(env.MONEY.idFromName('money-v1'));

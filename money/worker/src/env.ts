/**
 * Bindings, vars and secrets of the Worker "money" (../../wrangler.toml, ../../docs/design.md).
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { MoneyState } from './state.ts';

/** The name of the single MoneyState instance. */
export const MONEY_OBJECT = 'money-v1';
/** The header the Worker passes its request ID to MoneyState in. */
export const REQUEST_ID_HEADER = 'x-money-request-id';

export interface Env {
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

  // vars (committed in ../../wrangler.toml; BUILD_SHA added at deploy by deploy/deploy-vars.mjs)
  readonly PUBLIC_HOST: string;
  readonly ACCESS_ISSUER: string;
  /** Absent until "Infra apply" creates the app's Access application: every owner request is then UNAVAILABLE. */
  readonly ACCESS_AUDIENCE?: string;
  readonly BUILD_SHA?: string;

  // secrets from the deploy (Home's owner, app.toml identity_from)
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;

  /** `true` only in local development (`.dev.vars`) and tests: a loopback request is the owner without a login. */
  readonly DEV_AUTH_BYPASS?: string;
}

/** The deployed commit (BUILD_SHA), or `dev`. */
export function buildSha(env: Pick<Env, 'BUILD_SHA'>): string {
  const sha = (env.BUILD_SHA ?? '').trim();
  return /^[0-9a-f]{7,40}$|^test$/.test(sha) ? sha : 'dev';
}

/** Bindings of the Worker "api" (../../wrangler.toml), besides the variables every owner app has. */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { FetchTarget } from '@ziyixi/worker-kit';
import type { OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import type { ApiState } from './state.ts';

export interface Env extends OwnerServiceEnv {
  /** The single SQLite-backed object "api-v1": the programs, what each may do and what it did. */
  readonly API_STATE: DurableObjectNamespace<ApiState>;
  /** The page's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket api-backups: the daily backup (backup.ts). */
  readonly BACKUPS: R2Bucket;
  /** Storage's BackupObjects, props {app: api, namespace: api-copies}: the second copy of the backup. */
  readonly BACKUP_COPIES?: BackupObjects;
}

export const apiState = (env: Env): DurableObjectStub<ApiState> =>
  env.API_STATE.get(env.API_STATE.idFromName('api-v1'));

/**
 * The entrypoint of an app that has the plugin `programs`. tools/service-catalog/catalog.py writes one binding for each
 * into wrangler.toml, so no app is named here; undefined until that has been deployed.
 */
export const appOf = (env: Env, app: string): FetchTarget | undefined =>
  (env as unknown as Readonly<Record<string, FetchTarget | undefined>>)[
    `PROGRAMS_${app.toUpperCase().replaceAll('-', '_')}`
  ];

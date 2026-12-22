/** Bindings of the Worker "piano" (../../wrangler.toml), besides the variables every owner app has. */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import type { PianoState } from './state.ts';

export interface Env extends OwnerServiceEnv {
  /** The single SQLite-backed object "piano-v1": the shelf, and the owner's notes on every piece. */
  readonly PIANO: DurableObjectNamespace<PianoState>;
  /** The page's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket piano-backups: the owner's files (files.ts) and the daily backup (backup.ts). */
  readonly BACKUPS: R2Bucket;
  /** Storage's BackupObjects, props {app: piano, namespace: piano-copies}: the second copy of both (backup.ts). */
  readonly BACKUP_COPIES?: BackupObjects;
}

export const pianoState = (env: Env): DurableObjectStub<PianoState> => env.PIANO.get(env.PIANO.idFromName('piano-v1'));

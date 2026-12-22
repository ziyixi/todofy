/** Bindings of the Worker "memory" (../../wrangler.toml), besides the variables every owner app has. */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import type { MemoryState } from './state.ts';

export interface Env extends OwnerServiceEnv {
  /** The single SQLite-backed object "memory-v1": the memories, their revisions and how they are used. */
  readonly MEMORY: DurableObjectNamespace<MemoryState>;
  /** The page's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket memory-backups: the daily backup (backup.ts); none runs without it (local dev, tests). */
  readonly BACKUPS?: R2Bucket;
  /** Storage's BackupObjects, props {app: memory, namespace: memory-copies}: the backup's second copy (backup.ts). */
  readonly BACKUP_COPIES?: BackupObjects;
}

export const memoryState = (env: Env): DurableObjectStub<MemoryState> =>
  env.MEMORY.get(env.MEMORY.idFromName('memory-v1'));

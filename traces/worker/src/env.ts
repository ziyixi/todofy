/** Bindings, vars and secrets of the Worker "traces" (../../wrangler.toml). */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { TracesState } from './state.ts';

/** The name of the single TracesState instance. */
export const TRACES_OBJECT = 'traces-v1';

export interface Env {
  /** The single SQLite-backed object "traces-v1": two weeks of traces and the archive's index. */
  readonly TRACES: DurableObjectNamespace<TracesState>;
  /** The private bucket traces-backups: the archive of the days and the daily backup of its index; neither without it. */
  readonly BACKUPS?: R2Bucket;
  /** Storage's BackupObjects, props {app: traces, namespace: traces-copies}: the second copy of both. */
  readonly BACKUP_COPIES?: BackupObjects;

  // vars (committed in ../../wrangler.toml; BUILD_SHA added at deploy by deploy/deploy-vars.mjs)
  readonly PUBLIC_HOST: string;
  readonly BUILD_SHA?: string;

  // secrets (derived at deploy by deploy/deploy-vars.mjs)
  /** The SHA-256 (hex) of the bearer token the exporters send. Every export is refused without it. */
  readonly INGEST_TOKEN_SHA256?: string;
  /** The digest of the token being replaced, accepted beside it while its source key changes. */
  readonly INGEST_TOKEN_SHA256_PREVIOUS?: string;
}

export function traces(env: Env): DurableObjectStub<TracesState> {
  return env.TRACES.get(env.TRACES.idFromName(TRACES_OBJECT));
}

/**
 * The second copy of Tasks' newest complete backup (docs/backup.md "Second copy"): from `tasks-backups` into Tasks'
 * Dropbox namespace `tasks-copies` through Storage's BackupObjects (binding BACKUP_COPIES, @ziyixi/backup-copy). A copy
 * is the parts its manifest names, table by table (the parts backup-verify.ts checks), and the manifest last, each
 * under its key in the bucket: a daily backup's under backups/, a manual one's under manual/. The jobs object's Alarm
 * takes a copy step after the backup's and the verification's (jobs.ts), never while a backup job runs; Tasks' restore
 * runs outside the Worker and never reads the copy. The copy's state is the jobs object's key `second_copy`, beside the
 * backup's state: not in D1, so no backup holds it and a restore leaves it alone. Without the binding nothing is copied
 * and Ops hears nothing.
 */
import {
  copyDue,
  copyFacts,
  copyOps,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type CopyKv,
  type SourceObject,
} from '@ziyixi/backup-copy';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { BACKUP_ROOT, BACKUP_STALE_MS, LATEST, STATE_KEY, type BackupState } from './backup-runner.ts';
import { manifestParts } from './backup-verify.ts';

/** The bindings the copy reads. */
export interface CopyEnv {
  readonly BACKUPS?: R2Bucket;
  readonly BACKUP_COPIES?: BackupObjects;
}

/** A complete backup's objects before its manifest, from the manifest's text, or what is wrong with it. */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  const parts = manifestParts(manifest, prefix);
  if (typeof parts === 'string') return parts === 'too_many_parts' ? 'too_many_objects' : parts;
  return parts.map((part) => ({ key: part.key, bytes: part.bytes }));
}

function deps(env: CopyEnv, kv: CopyKv): CopyDeps {
  const backup = kv.get<BackupState>(STATE_KEY);
  const newest =
    backup?.last_key && backup.last_backup_at !== null
      ? { prefix: backup.last_key, backup_at: backup.last_backup_at }
      : null;
  return {
    kv,
    copies: env.BACKUP_COPIES,
    source: { bucket: env.BACKUPS, objects: copyObjects, pullRoot: BACKUP_ROOT, pullLatest: LATEST },
    newest,
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a backup job runs. */
export function runSecondCopy(env: CopyEnv, kv: CopyKv, now: number, held: boolean): Promise<number> {
  return runCopy(deps(env, kv), now, held);
}

/** When the next copy step is due: Infinity without the binding, while `held`, or with nothing to copy. */
export function secondCopyDue(env: CopyEnv, kv: CopyKv, held: boolean): number {
  return copyDue(deps(env, kv), held);
}

/** The status's view: not_configured without the binding. */
export function secondCopyFacts(env: CopyEnv, kv: CopyKv): CopyFacts {
  return copyFacts(deps(env, kv));
}

/**
 * Ops' view (ops.ts): the counters second_copy_at_ms and second_copy_backup_at_ms, and the warnings second_copy_failed
 * and second_copy_stale (the copied backup older than backup_stale's three days). Nothing when not configured.
 */
export function secondCopyOps(facts: CopyFacts | null, now: number) {
  if (facts === null) return { counters: {}, signals: [] };
  const { counters, warnings } = copyOps(facts, now, BACKUP_STALE_MS);
  return {
    counters,
    signals: warnings.map((warning) => ({ code: warning.code, severity: Severity.WARNING, metrics: warning.metrics })),
  };
}

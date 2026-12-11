/**
 * The second copy of Mailsort's newest complete backup (../../docs/backup.md "Second copy"): from `mailsort-backups`
 * into Mailsort's Dropbox namespace `mailsort-copies` through Storage's BackupObjects (binding BACKUP_COPIES,
 * @ziyixi/backup-copy). A copy is the parts its manifest names, table by table, and the manifest last, each under its
 * key in the bucket. MailsortState's alarm takes a copy step when one is due and neither a restore nor a backup step is
 * (state.ts `tick`), so it never runs while a backup job or a restore does, and it never holds the pipeline up. The
 * copy's state is the object's key `second_copy` beside the backup's: outside the tables a backup holds. Without the
 * binding nothing is copied and Ops hears nothing.
 */
import {
  copyDue,
  copyFacts,
  copyOps,
  familyParts,
  manifestJson,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type SourceObject,
} from '@ziyixi/backup-copy';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { BACKUP_FORMAT, BACKUP_ROOT, backupLatest, LATEST, type Kv } from './backup.ts';
import { BACKUP_STALE_MS } from './limits.ts';

/** The bindings the copy reads. */
export interface CopyEnv {
  readonly BACKUPS?: R2Bucket;
  readonly BACKUP_COPIES?: BackupObjects;
}

/** A complete backup's objects before its manifest (its tables' parts in order), or what is wrong with it. */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  return familyParts(manifestJson(manifest, BACKUP_FORMAT)?.tables, prefix);
}

function deps(env: CopyEnv, kv: Kv): CopyDeps {
  return {
    kv,
    copies: env.BACKUP_COPIES,
    source: { bucket: env.BACKUPS, objects: copyObjects, pullRoot: BACKUP_ROOT, pullLatest: LATEST },
    newest: backupLatest(kv),
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a backup job runs. */
export function runSecondCopy(env: CopyEnv, kv: Kv, now: number, held: boolean): Promise<number> {
  return runCopy(deps(env, kv), now, held);
}

/** When the next copy step is due: Infinity without the binding, while `held`, or with nothing to copy. */
export function secondCopyDue(env: CopyEnv, kv: Kv, held: boolean): number {
  return copyDue(deps(env, kv), held);
}

/** The status's view: not_configured without the binding. */
export function secondCopyFacts(env: CopyEnv, kv: Kv): CopyFacts {
  return copyFacts(deps(env, kv));
}

/**
 * Ops' view (ops-status.ts): the counters second_copy_at_ms and second_copy_backup_at_ms, and the warnings
 * second_copy_failed and second_copy_stale (the copied backup older than backup_stale's three days). Nothing when not
 * configured.
 */
export function secondCopyOps(facts: CopyFacts | null, now: number) {
  if (facts === null) return { counters: {}, signals: [] };
  const { counters, warnings } = copyOps(facts, now, BACKUP_STALE_MS);
  return {
    counters,
    signals: warnings.map((warning) => ({ code: warning.code, severity: Severity.WARNING, metrics: warning.metrics })),
  };
}

/** `second_copy_stale` at `now` (secondCopyOps' warning): what the backup status (GetBackupStatus) says of the copy. */
export function secondCopyStale(facts: CopyFacts, now: number): boolean {
  return copyOps(facts, now, BACKUP_STALE_MS).warnings.some((warning) => warning.code === 'second_copy_stale');
}

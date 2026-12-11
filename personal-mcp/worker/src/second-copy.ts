/**
 * The second copy of the SubscriptionStore's newest complete backup (docs/backup.md "Second copy"): from
 * `personal-mcp-backups` into Personal MCP's Dropbox namespace `personal-mcp-copies` through Storage's BackupObjects
 * (binding BACKUP_COPIES, @ziyixi/backup-copy). A copy is the parts its manifest names, the tables' and then the KV
 * keys' (the parts backup-verify.ts checks), and the manifest last, each under its key in the bucket. The store's Alarm
 * takes a copy step after its backup and verification steps (store.ts), never while a backup job runs, nor while a
 * restore is unfinished (the Alarm runs only the restore then). The copy's state is the KV key `second_copy`, one of
 * backup.ts's STATE_KEYS: no backup holds it and no restore writes it. Without the binding nothing is copied and Ops
 * hears nothing.
 *
 * Before its first copy the store checks the namespace once for a copy its bucket lacks (the package's pull-back,
 * docs/backup.md "Second copy"): on a new account it puts the newest complete copy back into the empty bucket, for the
 * owner's restore to find. The check's state is the KV key `second_copy_pull`, also one of STATE_KEYS.
 */
import {
  copyDue,
  copyFacts,
  copyOps,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type SourceObject,
} from '@ziyixi/backup-copy';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { BACKUP_KEY, BACKUP_ROOT, BACKUP_STALE_MS, LATEST, type BackupState, type BackupStorage } from './backup.ts';
import { manifestParts } from './backup-verify.ts';

/** A complete backup's objects before its manifest, from the manifest's text, or what is wrong with it. */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  const parts = manifestParts(manifest, prefix);
  if (typeof parts === 'string') return parts === 'too_many_parts' ? 'too_many_objects' : parts;
  return parts.map((part) => ({ key: part.key, bytes: part.bytes }));
}

function deps(storage: BackupStorage, bucket: R2Bucket | undefined, copies: BackupObjects | undefined): CopyDeps {
  const backup = storage.kv.get<BackupState>(BACKUP_KEY);
  const newest =
    backup?.last_key && backup.last_backup_at !== null
      ? { prefix: backup.last_key, backup_at: backup.last_backup_at }
      : null;
  return {
    kv: storage.kv,
    copies,
    source: { bucket, objects: copyObjects, pullRoot: BACKUP_ROOT, pullLatest: LATEST },
    newest,
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a backup job runs. */
export function runSecondCopy(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
  now: number,
  held: boolean,
): Promise<number> {
  return runCopy(deps(storage, bucket, copies), now, held);
}

/** When the next copy step is due: Infinity without the binding, while `held`, or with nothing to copy. */
export function secondCopyDue(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
  held: boolean,
): number {
  return copyDue(deps(storage, bucket, copies), held);
}

/** The status's view: not_configured without the binding. */
export function secondCopyFacts(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): CopyFacts {
  return copyFacts(deps(storage, bucket, copies));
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

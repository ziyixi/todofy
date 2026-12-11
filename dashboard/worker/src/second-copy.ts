/**
 * The second copy of HomeState's newest complete backup (docs/backup.md "Second copy"; docs/backup-second-copies.md):
 * from `home-backups` into Home's Dropbox namespace `home-copies` through Storage's BackupObjects (binding
 * BACKUP_COPIES, @ziyixi/backup-copy, the rules Personal MCP's personal-mcp/worker/src/second-copy.ts follows too). A
 * copy is the parts the manifest names, in its order (backup-verify.ts manifestParts), and the manifest last, each
 * under its key in the bucket: the backup as it is, so a table a backup leaves out (backup.ts EXCLUDED_TABLES) is in no
 * copy either, and latest.json is not copied. HomeState's Alarm takes a copy step when no backup or verification step
 * is due, in place of the queue's step (state.ts alarmStep), never while a backup job runs, nor while a restore is
 * unfinished (the Alarm takes only the restore's step then). A step creates at most OBJECTS_PER_STEP objects and makes
 * at most COPY_CALLS_PER_STEP calls. The copy's state is HomeState's KV key `second_copy` (SECOND_COPY_KEY): a backup
 * holds SQL tables only, and a restore never writes it. Without the binding nothing is copied and Home reports nothing.
 *
 * Before its first copy the object checks the namespace once for a copy its bucket lacks (the package's pull-back,
 * docs/backup.md "Second copy"): on a new account it puts the newest complete copy back into the empty bucket and
 * points latest.json at it, so the owner's restore that names no backup finds it. Its state is the KV key
 * `second_copy_pull`, which no backup holds either.
 */
import {
  copyDue,
  copyFacts,
  copyOps,
  OBJECTS_PER_STEP,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type SourceObject,
} from '@ziyixi/backup-copy';
import { BACKUP_KEY, BACKUP_ROOT, BACKUP_STALE_MS, LATEST, type BackupState, type BackupStorage } from './backup.ts';
import { manifestParts } from './backup-verify.ts';

/**
 * The calls one copy step makes at most, R2 reads and BackupObjects calls together: the manifest's read, one metadata
 * read before retrying the object a failed step stopped at, and per object two reads (its hash, then the stream it
 * creates from, for one above a 4 MiB hash block), its create and a metadata read when the key is there. Within the
 * Alarm's MAX_OUTBOUND_PER_ALARM (op-queue.ts; test/second-copy.test.ts holds the two). A pull-back step makes fewer:
 * the manifest's read, per object a metadata read, a read and a put, and at its end latest.json's metadata read and put.
 */
export const COPY_CALLS_PER_STEP = 2 + 4 * OBJECTS_PER_STEP;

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

/** A backup job runs: the copy waits (its steps keep the Alarm coming). */
function held(storage: BackupStorage): boolean {
  return Boolean(storage.kv.get<BackupState>(BACKUP_KEY)?.job);
}

/** Runs the copy's step due at `now`, if any; answers when the next is due. */
export function runSecondCopy(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
  now: number,
): Promise<number> {
  return runCopy(deps(storage, bucket, copies), now, held(storage));
}

/** When the copy's next step is due: Infinity without the binding, while a backup job runs, or with nothing to copy. */
export function secondCopyDue(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): number {
  return copyDue(deps(storage, bucket, copies), held(storage));
}

/** The copy's facts: `not_configured` without the binding (or the bucket). */
export function secondCopyFacts(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): CopyFacts {
  return copyFacts(deps(storage, bucket, copies));
}

/** One of Home's own conditions about its second copy (digest.ts adds the source). */
export interface SecondCopyCondition {
  readonly code: 'second_copy_failed' | 'second_copy_stale' | 'second_copy_missing';
  readonly severity: 'warning';
  readonly metrics: Readonly<Record<string, number>>;
}

/**
 * Home's own conditions (source `dashboard`), as an app's Ops reports its copy: second_copy_failed (its code counted)
 * while the last job failed and none completed since, second_copy_missing while the last check of a complete copy
 * found files gone, and second_copy_stale when the copied backup completed more than backup_stale's three days ago, or
 * there is no copy that long after the copy found its binding. All warnings; nothing without the binding.
 */
export function secondCopyConditions(facts: CopyFacts | null, now: number): SecondCopyCondition[] {
  if (facts === null) return [];
  return copyOps(facts, now, BACKUP_STALE_MS).warnings.map((warning) => ({
    code: warning.code,
    severity: 'warning' as const,
    metrics: warning.metrics,
  }));
}

/** `second_copy_stale` at `now`: what GetBackupStatus and the backup overview say of Home's own copy. */
export function secondCopyStale(facts: CopyFacts, now: number): boolean {
  return secondCopyConditions(facts, now).some((condition) => condition.code === 'second_copy_stale');
}

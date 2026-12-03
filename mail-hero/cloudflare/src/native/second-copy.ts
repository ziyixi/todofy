/**
 * The second copy of Mail Hero's newest complete snapshot (docs/native-backup.md「第二副本」): from BACKUP_STORE into
 * Mail Hero's Dropbox namespace `mail-hero-copies` through Storage's BackupObjects (binding BACKUP_COPIES, the shared
 * @ziyixi/backup-copy). Only new objects are created. A snapshot's object files are named by their mail-store key
 * (`objects/<sha256 of the key>.bin`) and a key's bytes never change, so the namespace keeps each object file once, at
 * its path without the snapshot's prefix (the `target`); a copy skips those the last complete copy's manifest named,
 * and lists the namespace's `objects/` once when that manifest is not in BACKUP_STORE any more (or there is no copy
 * yet). Then the snapshot's control files and database pages under its own prefix, and its manifest last: a copy is
 * complete only once its manifest is there.
 *
 * The coordinator's Alarm takes a copy step only in an invocation with nothing else to do: no snapshot running or
 * holding its lease, no maintenance mode, no job and no maintenance pass due (coordinator.ts), so the copy never holds
 * up mail and never runs beside a snapshot. A step reads BACKUP_STORE and calls BackupObjects only: no D1 query, no
 * MAIL_STORE read, nothing of a mail's content parsed or logged (the library logs prefixes, counts and codes). The
 * copy's state is the object's key-value storage (`second_copy`, and the newest snapshot under NEWEST_KEY), which no
 * snapshot holds (its control export names its tables). Without the binding nothing is copied and Ops hears nothing.
 */
import {
  copyDue, copyFacts, copyOps, manifestJson, runCopy, type BackupObjects, type CopyDeps, type CopyFacts, type CopyKv,
  type Newest, type SourceObject,
} from '@ziyixi/backup-copy';

/** The newest complete snapshot, as the runner completed it (recordNewest): the copy's `newest`. */
export const NEWEST_KEY = 'second_copy_newest';
/** Where the namespace keeps every object file once; the copy lists it when it must. */
export const OBJECTS_ROOT = 'objects/';
/** The second copy is stale once the snapshot it holds completed this long ago: backup_stale's own bound (alerts.ts). */
export const SECOND_COPY_STALE_MS = 36 * 3_600_000;
const FORMAT = 'mailhero.native-backup.v2';
const MANIFEST_KEY = /^snapshots-v2\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\/manifest\.json$/;
const OBJECT_PATH = /^objects\/[0-9a-f]{64}\.bin$/;

/** The bindings the copy reads. */
export interface CopyEnv {
  readonly BACKUP_STORE?: R2Bucket;
  readonly BACKUP_COPIES?: BackupObjects;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** A manifest's files (native-backup-format.ts NativeBackupFile), or null when it is not a v2 manifest. */
function files(manifest: string): Record<string, unknown>[] | null {
  const value = manifestJson(manifest, FORMAT);
  if (value === null || value.version !== 2 || !Array.isArray(value.files)) return null;
  return (value.files as unknown[]).every(isRecord) ? value.files as Record<string, unknown>[] : null;
}

/**
 * A complete snapshot's objects before its manifest: its object files first, each with the namespace path its
 * manifest names as its target and marked shared, then its other files under the snapshot's prefix; or what is wrong.
 */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  const listed = files(manifest);
  if (listed === null) return 'manifest_invalid';
  const objects: SourceObject[] = [];
  const rest: SourceObject[] = [];
  for (const file of listed) {
    if (typeof file.path !== 'string' || !isCount(file.bytes)) return 'manifest_invalid';
    if (file.kind === 'object') {
      if (!OBJECT_PATH.test(file.path)) return 'manifest_invalid';
      objects.push({ key: prefix + file.path, target: file.path, bytes: file.bytes, shared: true });
    } else rest.push({ key: prefix + file.path, bytes: file.bytes });
  }
  return [...objects, ...rest];
}

/** The object files a manifest names, by their namespace path: after its copy completed, those are there. */
export function sharedObjects(manifest: string): ReadonlySet<string> {
  return new Set((files(manifest) ?? []).filter((file) => file.kind === 'object' && typeof file.path === 'string')
    .map((file) => file.path as string));
}

/** The newest complete snapshot the runner recorded, or null. */
export function newestSnapshot(kv: CopyKv): Newest | null {
  const value = kv.get<Newest>(NEWEST_KEY);
  return isRecord(value) && typeof value.prefix === 'string' && Number.isSafeInteger(value.backup_at) ? value : null;
}

/**
 * Records the snapshot the runner just completed (its marker's manifest key, and when it was verified) as the newest;
 * nothing for anything else. Answers whether it changed.
 */
export function recordNewest(kv: CopyKv, completed: { key: string; verified_at: string } | null): boolean {
  if (completed === null || !MANIFEST_KEY.test(completed.key)) return false;
  const backupAt = Date.parse(completed.verified_at);
  if (!Number.isSafeInteger(backupAt)) return false;
  const prefix = completed.key.slice(0, -'manifest.json'.length);
  const current = newestSnapshot(kv);
  if (current?.prefix === prefix && current.backup_at === backupAt) return false;
  kv.put(NEWEST_KEY, { prefix, backup_at: backupAt });
  return true;
}

/** Without the binding nothing reads the key-value storage: the copy is not configured. */
function deps(env: CopyEnv, kv: CopyKv): CopyDeps {
  const configured = env.BACKUP_COPIES !== undefined && env.BACKUP_STORE !== undefined;
  return {
    kv, copies: env.BACKUP_COPIES, newest: configured ? newestSnapshot(kv) : null,
    source: { bucket: env.BACKUP_STORE, objects: copyObjects, shared: sharedObjects, listed: OBJECTS_ROOT },
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a snapshot runs or holds its lease. */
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
 * Ops' view (ops-core.ts): the counters second_copy_at_ms and second_copy_backup_at_ms, and the warnings
 * second_copy_failed and second_copy_stale (the copied snapshot older than backup_stale's 36 hours). Nothing when not
 * configured, or when the coordinator did not answer the facts.
 */
export function secondCopyOps(facts: CopyFacts | null | undefined, now: number) {
  if (facts === null || facts === undefined) return { counters: {}, warnings: [] };
  return copyOps(facts, now, SECOND_COPY_STALE_MS);
}

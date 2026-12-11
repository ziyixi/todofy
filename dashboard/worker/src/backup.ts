/**
 * The daily backup of HomeState (docs/backup.md): every table of its SQLite, into the private bucket `home-backups`
 * (binding HOME_BACKUPS), one bounded step per Alarm of the object (state.ts). The job is the apps' shared one
 * (@ziyixi/backup-kit `sqlBackup`, read by rowid), without the KV family: HomeState keeps its data in SQL, and its KV
 * holds only this job's and a restore's own state. This module holds what is Home's: the format, what a backup leaves
 * out, when it runs, and the conditions the digest reports.
 *
 *   backups/<job start>/tables/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a
 *                                                         JSON array: its rowid, then its columns
 *   backups/<job start>/manifest.json                     written after every part: a prefix without it is incomplete
 *   latest.json                                           {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-11-28T054700Z`). The manifest (home-backup-v1) holds the schema
 * version, each table's CREATE statement and columns (and an AUTOINCREMENT table's sequence), and each part's rows,
 * bytes and SHA-256.
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`) and EXCLUDED_TABLES. A table added later is backed
 * up without a change here.
 *
 * A job starts daily at 05:47 UTC, and at once when the object has no backup state yet (the first job after the release
 * that bound the bucket, or after a restore). A store without rows (a new object waiting for its restore) writes no
 * backup, so latest.json keeps naming real data. The first step fixes each table's max rowid and, like every step,
 * reads synchronously, the tables with the fewest rows first, until STEP_BYTES: a store that fits is one consistent
 * snapshot, and a larger one adds rows of its biggest tables up to the planned rowid in later steps. A cursor moves
 * only after its part is stored, so a failed step repeats from there and overwrites the same keys. MAX_ERRORS failed
 * steps in a row fail the job, which starts again FAILED_RETRY_MS later, or at the next 05:47 after MAX_FAILED_JOBS
 * failed jobs in a row. A job never touches another backup; after its manifest, all but the newest KEEP complete
 * backups are deleted with every incomplete prefix older than it.
 *
 * Only the Alarm (this job, its verification and its second copy) and the owner's RestoreBackup (latest.json and the
 * manifest: restore.ts) call R2; the tick never does.
 * Logs carry keys, counts and codes only, never row content.
 */
import {
  BACKUP_CONTINUE_MS,
  BACKUP_ERROR_RETRY_MS,
  BACKUP_FAILED_RETRY_MS,
  BACKUP_KEEP,
  BACKUP_KEY,
  BACKUP_MAX_ERRORS,
  BACKUP_MAX_FAILED_JOBS,
  BACKUP_STALE_MS,
  BACKUP_STEP_BYTES,
  type BackupFacts as JobFacts,
  type BackupState,
  type BackupStorage,
  drillOps,
  type DrillCondition,
  type DrillRecord,
  sqlBackup,
} from '@ziyixi/backup-kit';
import type { OpsSeverity } from './api-types.ts';
import type { VerifyResult } from './backup-verify.ts';
import { GUARD_EXCLUDED_TABLES } from './guardrails/schema.ts';
import { PLATFORM_OPS_KEY_TABLES } from './platform-ops-key.ts';
import { PASSKEY_TABLES } from './passkeys.ts';

export {
  BACKUP_KEY,
  BACKUP_ROOT,
  BACKUP_STALE_MS,
  encodeValue,
  LATEST,
  MANIFEST,
  rowLine,
  sha256Hex,
  timestamp,
  type BackupPart,
  type BackupState,
  type BackupStorage,
  type StoreTable,
} from '@ziyixi/backup-kit';

export const BACKUP_FORMAT = 'home-backup-v1';
/**
 * HomeState's schema. Bump it with any table or column change (test/runtime/backup.test.ts pins the tables). 2: the
 * incident inbox's ops_items and ops_audit (items/schema.ts); a version-1 backup restores with them empty. 3: the
 * guardrails' ops_rounds, ops_runs, ops_requests and ops_fix_locks (guardrails/schema.ts); an older backup restores
 * with them empty. 4: the signing key of the VPS operations method, platform_ops_key (platform-ops-key.ts), which a
 * backup leaves out; an older backup restores as before. 5: the passkeys' passkeys and passkey_challenges
 * (passkeys.ts), which a backup leaves out too; an older backup restores as before. 6: the usage history's usage_days
 * and usage_windows (usage-history.ts); an older backup restores with them empty, and the history starts again from
 * the next day.
 */
export const SCHEMA_VERSION = 6;
/** Complete backups kept, the new one included. */
export const KEEP = BACKUP_KEEP;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const STEP_BYTES = BACKUP_STEP_BYTES;
/** While a job runs, the next step comes this soon; after a failed step, ERROR_RETRY_MS. */
export const CONTINUE_MS = BACKUP_CONTINUE_MS;
export const ERROR_RETRY_MS = BACKUP_ERROR_RETRY_MS;
export const MAX_ERRORS = BACKUP_MAX_ERRORS;
export const FAILED_RETRY_MS = BACKUP_FAILED_RETRY_MS;
export const MAX_FAILED_JOBS = BACKUP_MAX_FAILED_JOBS;
/** 05:47 UTC: clear of the other apps' daily backups (04:17 to 05:25) and of Home's half-hour ticks. */
const RUN_MINUTE = 5 * 60 + 47;
/**
 * The KV keys of the job's, a restore's, a verification's and the second copy's own state (HomeState's KV holds nothing
 * else, and no backup holds the KV).
 */
export const RESTORE_KEY = 'restore';
/** The last backup verification and the one running (backup-verify.ts). */
export const VERIFY_KEY = 'verify';
/** The second copy's state (second-copy.ts; @ziyixi/backup-copy's COPY_KEY). */
export const SECOND_COPY_KEY = 'second_copy';
/**
 * Tables a backup leaves out and a restore does not fill: the guardrails' one-time decision tokens; the private key
 * Home signs the VPS operations method with (platform-ops-key.ts), which never leaves this object, so a restored store
 * makes a key of its own, whose public key the owner installs on the VPS again; and the owner's passkeys and their
 * challenges (passkeys.ts). A restored store has no passkey, so one the owner removed after the backup never comes
 * back; the owner registers again in a registration window (docs/backup.md).
 */
export const EXCLUDED_TABLES: readonly string[] = [
  ...GUARD_EXCLUDED_TABLES,
  ...PLATFORM_OPS_KEY_TABLES,
  ...PASSKEY_TABLES,
];

/** What the digest and GetBackupStatus report: none of it without the binding. */
export interface BackupFacts extends JobFacts {
  /** Failed jobs since the last complete one, a retry job running included. */
  failed_jobs: number;
  /** The newest verification that ended (backup-verify.ts), once there is one. */
  verify?: VerifyResult;
}
/** One of Home's own conditions about its backup (digest.ts adds the source). */
export interface BackupCondition {
  readonly code: 'backup_stale' | 'backup_failed' | 'backup_verify_failed';
  readonly severity: OpsSeverity;
  readonly metrics: Readonly<Record<string, number>>;
}

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  runMinute: RUN_MINUTE,
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES },
  order: 'rowid',
});
/** Every table of the store but SQLite's, Cloudflare's and EXCLUDED_TABLES, by name. */
export const storeTables = backupJob.storeTables;
/** No row in any table a backup holds: a new object, which a restore may fill. */
export const storeIsEmpty = backupJob.storeIsEmpty;
/** The first 05:47 UTC after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
export const nextRun = backupJob.nextRun;
/** Runs the step due at `now`, if any. The caller arms the Alarm for backupStatus().due. */
export const runBackup = (storage: BackupStorage, bucket: R2Bucket | undefined, now: number): Promise<void> =>
  backupJob.runBackup(storage, bucket, now);

/** The facts the digest and GetBackupStatus report, and when the next step is due: Infinity without the binding. */
export function backupStatus(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
): { facts: BackupFacts | null; due: number } {
  const { facts, due } = backupJob.backupStatus(storage, bucket);
  if (!facts) return { facts, due };
  const last = storage.kv.get<{ last: VerifyResult | null }>(VERIFY_KEY)?.last ?? null;
  const failed = storage.kv.get<BackupState>(BACKUP_KEY)?.failed_jobs ?? 0;
  return { facts: { ...facts, failed_jobs: failed, ...(last === null ? {} : { verify: last }) }, due };
}

/**
 * Home's own conditions (digest.ts, source `dashboard`): backup_stale (critical) and backup_failed (warning), as Personal
 * MCP's Ops reports its own, and backup_verify_failed (warning) while the last verification failed. Nothing without the
 * binding. backup_failed holds from a failed job until a job completes, through the retry jobs too (Personal MCP's
 * clears while one runs): a reminder that closed and opened again around each retry would take a new attention
 * occurrence number every time.
 */
/**
 * Home's own monthly restore drill (restore.ts drillStep; @ziyixi/backup-kit drill.ts), source `dashboard`: warnings
 * restore_drill_failed (the newest drill failed; its code is the metric, with age_hours) and restore_drill_stale (no
 * passed drill for 35 days, counted from the first drill while none has). Nothing before the first drill.
 */
export function drillConditions(record: DrillRecord | null, now: number): DrillCondition<OpsSeverity>[] {
  return drillOps<OpsSeverity>(record, now, { warning: 'warning' }).signals;
}

export function backupConditions(facts: BackupFacts | null, now: number): BackupCondition[] {
  const out: BackupCondition[] = [];
  const last = facts?.last_backup_at ?? null;
  const age = last === null ? null : Math.max(Math.floor((now - last) / 1000), 0);
  const since = last ?? facts?.since ?? null;
  if (since !== null && now - since > BACKUP_STALE_MS)
    out.push({
      code: 'backup_stale',
      severity: 'critical',
      metrics: age === null ? { has_backup: 0 } : { age_seconds: age, has_backup: 1 },
    });
  if ((facts?.failed_jobs ?? 0) > 0) out.push({ code: 'backup_failed', severity: 'warning', metrics: {} });
  // The last verification failed (backup-verify.ts): each problem's count by its code, until a later one passes.
  const verify = facts?.verify;
  if (verify !== undefined && verify.code !== null)
    out.push({ code: 'backup_verify_failed', severity: 'warning', metrics: { ...verify.failures } });
  return out;
}

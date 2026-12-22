/**
 * The daily backup of HomeState (docs/backup.md): every table of its SQLite, into the private bucket `home-backups`
 * (binding BACKUPS), one bounded step per Alarm of the object (state.ts). The job is the apps' shared one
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
 * The kit's host (`homeBackup`) runs it with what follows it: the check of the newest backup while a `backup_verify`
 * runs (backup-verify.ts), and its second copy (docs/backup.md "Second copy"; docs/backup-second-copies.md) into Home's
 * Dropbox namespace `home-copies` through Storage's BackupObjects (binding BACKUP_COPIES): the parts the manifest names,
 * in its order, and the manifest last, so a table a backup leaves out is in no copy either. Their state is in
 * HomeState's KV, which no backup holds and no restore writes.
 *
 * Only the Alarm (these steps) and the owner's RestoreBackup (latest.json and the manifest: restore.ts) call R2; the
 * tick never does.
 * Logs carry keys, counts and codes only, never row content.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import {
  BACKUP_CONTINUE_MS,
  type BackupStorage,
  drillOps,
  type DrillCondition,
  type DrillRecord,
  sqlBackup,
} from '@ziyixi/backup-kit';
import { backupHost, type BackupHost, backupParts, type BackupReport } from '@ziyixi/backup-kit/host';
import { step } from '@ziyixi/tracing';
import type { OpsSeverity } from './api-types.ts';
import { GUARD_EXCLUDED_TABLES } from './guardrails/schema.ts';
import { PLATFORM_OPS_KEY_TABLES } from './platform-ops-key.ts';
import { PASSKEY_TABLES } from './passkeys.ts';

export { encodeValue, rowLine, type BackupStorage } from '@ziyixi/backup-kit';
export type { BackupHost, BackupReport };

export const BACKUP_FORMAT = 'home-backup-v1';
/**
 * HomeState's schema. Bump it with any table or column change (test/runtime/backup.test.ts pins the tables). 2: the
 * incident inbox's ops_items and ops_audit (items/schema.ts); a version-1 backup restores with them empty. 3: the
 * guardrails' ops_rounds, ops_runs, ops_requests and ops_fix_locks (guardrails/schema.ts); an older backup restores
 * with them empty. 4: the signing key of the VPS operations method, platform_ops_key (platform-ops-key.ts), which a
 * backup leaves out; an older backup restores as before. 5: the passkeys' passkeys and passkey_challenges
 * (passkeys.ts), which a backup leaves out too; an older backup restores as before. 6: the usage history's usage_days
 * and usage_windows (usage-history.ts); an older backup restores with them empty, and the history starts again from
 * the next day. 7: the status history's status_days (status-days.ts); an older backup restores with it empty.
 */
export const SCHEMA_VERSION = 7;
/** The Alarm's next step comes this soon while something is due. */
export const CONTINUE_MS = BACKUP_CONTINUE_MS;
/** 05:47 UTC: clear of the other apps' daily backups (04:17 to 05:25) and of Home's half-hour ticks. */
const RUN_MINUTE = 5 * 60 + 47;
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

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  runMinute: RUN_MINUTE,
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES },
  order: 'rowid',
  around: (name, job, run) => step(`backup.${name}`, [`home-${job}`], run),
});
/** The whole backup, for HomeState's Alarm and its views: nothing without the bucket, no copy without BACKUP_COPIES. */
export const homeBackup = (
  storage: BackupStorage,
  { BACKUPS: bucket, BACKUP_COPIES: copies }: { BACKUPS?: R2Bucket; BACKUP_COPIES?: BackupObjects },
): BackupHost => backupHost(storage, { job: backupJob, bucket, copies });

const SEVERITY = { critical: 'critical', warning: 'warning' } as const satisfies Record<string, OpsSeverity>;

/**
 * Home's own conditions (digest.ts, source `dashboard`), as an app's Ops reports its own: backup_stale (critical) and
 * backup_failed (warning, from a failed job until one completes), backup_verify_failed while the last verification
 * failed, and second_copy_failed, second_copy_missing and second_copy_stale (warnings). Nothing without the bucket.
 */
export const backupConditions = (report: BackupReport, now: number) =>
  backupParts(report, now, SEVERITY).flatMap((part): BackupCondition[] => part.signals);
/** One of them (digest.ts adds the source). */
export type BackupCondition = ReturnType<typeof backupParts<OpsSeverity>>[number]['signals'][number];

/**
 * Home's own monthly restore drill (restore.ts drillStep; @ziyixi/backup-kit drill.ts), source `dashboard`: warnings
 * restore_drill_failed (the newest drill failed; its code is the metric, with age_hours) and restore_drill_stale (no
 * passed drill for 35 days, counted from the first drill while none has). Nothing before the first drill.
 */
export function drillConditions(record: DrillRecord | null, now: number): DrillCondition<OpsSeverity>[] {
  return drillOps<OpsSeverity>(record, now, SEVERITY).signals;
}

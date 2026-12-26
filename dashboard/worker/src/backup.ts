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
 * When it runs, is tried again and is given up is its `[[jobs]]` row (app.toml, jobs.ts; docs/jobs.md); a new or restored
 * object runs it at once. A store without rows (a new object waiting for its restore) writes no
 * backup, so latest.json keeps naming real data. The first step fixes each table's max rowid and, like every step,
 * reads synchronously, the tables with the fewest rows first, until STEP_BYTES: a store that fits is one consistent
 * snapshot, and a larger one adds rows of its biggest tables up to the planned rowid in later steps. A cursor moves
 * only after its part is stored, so a failed step repeats from there and overwrites the same keys. MAX_ERRORS failed
 * steps in a row fail the try; the next one starts over. A job never touches another backup; after its manifest, all but the newest KEEP complete
 * backups are deleted with every incomplete prefix older than it.
 *
 * The kit's store host (restore.ts `homeBackup`) runs it, after the restore of an empty store, with what follows it: the
 * check of the newest backup while a `backup_verify` runs (backup-verify.ts), and its second copy (docs/backup.md
 * "Second copy"; docs/backup-second-copies.md) into Home's Dropbox namespace `home-copies` through Storage's
 * BackupObjects (binding BACKUP_COPIES): the parts the manifest names, in its order, and the manifest last, so a table a
 * backup leaves out is in no copy either. Their state is in HomeState's KV, which no backup holds and no restore writes.
 *
 * Only the Alarm (these steps, and a restore's) and the owner's RestoreBackup (latest.json and the manifest) call R2;
 * the tick never does.
 * Logs carry keys, counts and codes only, never row content.
 */
import {
  BACKUP_CONTINUE_MS,
  type BackupSignal,
  drillOps,
  type DrillCondition,
  type DrillRecord,
  sqlBackup,
  verifyOps,
} from '@ziyixi/backup-kit';
import { backupParts } from '@ziyixi/backup-kit/host';
import type { StoreReport } from '@ziyixi/backup-kit/store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { RETIRED_TABLES } from './guardrails/schema.ts';
import { JOBS } from './jobs.ts';
import { PASSKEY_TABLES } from './passkeys.ts';

export { type BackupStorage } from '@ziyixi/backup-kit';
export type { StoreReport };

export const BACKUP_FORMAT = 'home-backup-v1';
/**
 * HomeState's schema. Bump it with any table or column change (test/runtime/backup.test.ts pins the tables). 2: the
 * incident inbox's ops_items and ops_audit (items/schema.ts); a version-1 backup restores with them empty. 3: the
 * guardrails' ops_rounds, ops_runs, ops_requests and ops_fix_locks (guardrails/schema.ts); an older backup restores
 * with them empty. 4: the signing key of the former operations channel to the VPS, which a backup left out; an older
 * backup restores as before. 5: the passkeys' passkeys and passkey_challenges (passkeys.ts), which a backup leaves out
 * too; an older backup restores as before. 6: the usage history's usage_days
 * and usage_windows (usage-history.ts); an older backup restores with them empty, and the history starts again from
 * the next day. 7: the status history's status_days (status-days.ts); an older backup restores with it empty. 8: that
 * signing key's table is gone; an older backup restores as before. 9: what the errors' cards make of an item
 * (items/schema.ts: handler, cause, openings, retry_at, report), and the ops rounds' table is gone; an older backup's
 * items start anew (items/move.ts), and its rounds stay out. 10: the items' columns of the approvals and of how bad an
 * item was are gone (items/schema.ts RETIRED_ITEM_COLUMNS); a restore leaves an older backup's out. 11: the quota brake's guard_applied is
 * gone; a restore leaves an older backup's out.
 */
export const SCHEMA_VERSION = 11;
/** The Alarm's next step comes this soon while something is due. */
export const CONTINUE_MS = BACKUP_CONTINUE_MS;
/**
 * Tables a backup leaves out and a restore does not fill: those of earlier releases, which only an
 * older backup still names (guardrails/schema.ts RETIRED_TABLES), and the owner's passkeys and their challenges
 * (passkeys.ts). A restored store has no passkey, so one the owner removed after the
 * backup never comes back; the owner registers again in a registration window (docs/backup.md).
 */
export const EXCLUDED_TABLES: readonly string[] = [...RETIRED_TABLES, ...PASSKEY_TABLES];

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['home-backup'], kv),
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES },
  order: 'rowid',
  around: (name, job, run) => step(`backup.${name}`, [`home-${job}`], run),
});

/**
 * Home's own conditions (digest.ts, source `dashboard`), as an app's Ops reports its own: backup_stale and
 * backup_failed (from a failed job until one completes), backup_verify_failed while the last verification failed,
 * second_copy_failed, second_copy_missing and second_copy_stale, and maintenance_mode (its metric the reason:
 * `store_not_empty`) while an older backup is not in the rows of a Home that went on without it. Nothing without the
 * bucket.
 */
export function backupConditions(report: StoreReport, now: number): BackupCondition[] {
  const parts = [...backupParts(report, now), verifyOps(report.verify)];
  const conditions = parts.flatMap((part): BackupCondition[] => part.signals);
  const { unrestored } = report;
  if (unrestored !== null) conditions.push({ code: 'maintenance_mode', metrics: { [unrestored.code]: 1 } });
  return conditions;
}
/** One of them (digest.ts adds the source). */
export type BackupCondition =
  | (ReturnType<typeof backupParts>[number] | ReturnType<typeof verifyOps>)['signals'][number]
  | BackupSignal<'maintenance_mode'>;

/**
 * Home's own monthly restore drill (restore.ts drillStep; @ziyixi/backup-kit drill.ts), source `dashboard`:
 * restore_drill_failed (the newest drill failed; its code is the metric, with age_hours) and restore_drill_stale (no
 * passed drill for 35 days, counted from the first drill while none has). Nothing before the first drill.
 */
export function drillConditions(record: DrillRecord | null, now: number): DrillCondition[] {
  return drillOps(record, now).signals;
}

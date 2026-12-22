/**
 * The daily backup of the SubscriptionStore (docs/backup.md): every table of its SQLite and every key of its KV, into
 * the private bucket `personal-mcp-backups` (binding BACKUPS), one bounded step per Alarm of the object (store.ts). The
 * job is the apps' shared one (@ziyixi/backup-kit `sqlBackup`, read by rowid, with the KV family and manual backups);
 * this module holds what is Personal MCP's: the format, what a backup leaves out, when it runs:
 *
 *   backups/<job start>/tables/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a
 *                                                         JSON array: its rowid, then its columns
 *   backups/<job start>/kv/<n:05d>.ndjson.gz              the KV keys, one [key, value] per line
 *   backups/<job start>/manifest.json                     written after every part: a prefix without it is incomplete
 *   latest.json                                           {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-10-28T052300Z`). The manifest (personal-mcp-backup-v1) holds
 * the schema version, what started the job (`trigger`), each table's CREATE statement and columns (and an AUTOINCREMENT
 * table's sequence), and each part's rows, bytes and SHA-256.
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`), DERIVED_TABLES, which a restore rebuilds, and
 * PUSH_TABLES and SEEN_TABLES, which a restore leaves empty; every KV key but STATE_KEYS, which describe the backup, its verification,
 * its second copy and the restore themselves, or hold ops-v1's guard (guard.ts), which ops-v1 keeps out of backups. A
 * table added later is backed up without a change here. The operation run ledger (`op_runs`, op-runs.ts) is backed up too, but a refused run is no data
 * (NO_DATA_ROWS): it never makes a store non-empty, and a restore deletes it before it loads.
 *
 * A job starts daily at 05:23 UTC, and at once when the object has no backup state yet (the first job after the release
 * that bound the bucket, or after a restore). A store without rows (a new object waiting for its restore) writes no
 * backup, so latest.json keeps naming real data. The first step fixes each table's max rowid and, like every step,
 * reads synchronously, the tables with the fewest rows first, until STEP_BYTES: a store that fits is one consistent
 * snapshot, and a larger one adds rows of its biggest tables up to the planned rowid in later steps. A cursor moves
 * only after its part is stored, so a failed step repeats from there and overwrites the same keys. MAX_ERRORS failed
 * steps in a row fail the job, which starts again FAILED_RETRY_MS later, or at the next 05:23 after MAX_FAILED_JOBS
 * failed jobs in a row. A job never touches another backup; after its manifest, all but the newest KEEP complete
 * backups are deleted with every incomplete prefix older than it. A scheduled job is stored as it starts, before its
 * first step awaits R2, so a manual start meanwhile finds it running.
 *
 * A manual backup (the ops.catalog.v1 operation backup_now, op-runs.ts) is the same job, started at once for its run:
 * its manifest says `"trigger": "manual"`, and so does the manifest object's R2 metadata, which the retention reads in
 * its one listing. It never takes one of the KEEP places: only the newest complete manual backup is kept beside them.
 * Nor does it move the daily schedule: it ends with next_run and failed_jobs as they were (a scheduled job that fell
 * due meanwhile starts once it ends), and sets the outcome (status, the last backup) as any job does. Nothing in the
 * store pauses while a job runs: each step holds the object only for its synchronous read.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  BACKUP_CONTINUE_MS,
  BACKUP_ERROR_RETRY_MS,
  BACKUP_FAILED_RETRY_MS,
  BACKUP_KEEP,
  BACKUP_KEY,
  BACKUP_STEP_BYTES,
  type BackupFacts,
  backupOps as kitBackupOps,
  type BackupState as JobState,
  type BackupStorage,
  DRILL_KEY,
  drillOps,
  type DrillRecord,
  type ManualEnd,
  type ManualFacts,
  sqlBackup,
} from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';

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
  type BackupFacts,
  type BackupPart,
  type BackupStorage,
  type ManualEnd,
  type ManualFacts,
} from '@ziyixi/backup-kit';

export const BACKUP_FORMAT = 'personal-mcp-backup-v1';
/**
 * The store's schema. Bump it with any table or column change (test/runtime/backup.test.ts pins the tables).
 * 2: the operation run ledger `op_runs` (op-runs.ts).
 * 3: periodic private action notices and confirmations (private-actions.ts).
 * 4: each private app's weekly cycle codes `private_weekly_cycles` (private-actions.ts).
 * 5: the daily newsletter's headlines and the owner's feedback `newsletter_editions`, `newsletter_feedback`
 *    (newsletter-notes.ts).
 * 6: the push path's tables `subscriptions` and `deliveries` are left out (PUSH_TABLES).
 * 7: the scheduled runs' reports for the owner `run_reports` (run-reports.ts).
 * 8: each private app's periodic weekly reports `private_weekly_reports` (private-actions.ts).
 * 9: cross-agent coordination inbox `agent_inbox` (agent-inbox.ts).
 * 10: the assistant's schedule registry `scheduled_tasks`, `scheduled_runs` (schedules.ts), and the owner's agreements
 *     `agreements`, `agreement_versions`, `agreement_reviews` (agreements.ts).
 * 11: which assistant runs a scheduled task, `scheduled_tasks.assistant` (schedules.ts).
 * 12: which assistant is in charge, `assistant_terms` (assistants.ts), and what each scheduled task does, `task_texts`
 *     (task-texts.ts).
 */
export const SCHEMA_VERSION = 12;
/** Complete scheduled backups kept, the new one included; beside them, the newest complete manual one. */
export const KEEP = BACKUP_KEEP;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const STEP_BYTES = BACKUP_STEP_BYTES;
/** While a job runs, the next step comes this soon; after a failed step, ERROR_RETRY_MS. */
export const CONTINUE_MS = BACKUP_CONTINUE_MS;
export const ERROR_RETRY_MS = BACKUP_ERROR_RETRY_MS;
export const FAILED_RETRY_MS = BACKUP_FAILED_RETRY_MS;
/** 05:23 UTC: clear of Mail Hero's 04:17, Model Router's 04:47, Tasks' 10:00 and Home's half-hour ticks. */
const RUN_MINUTE = 5 * 60 + 23;
export const RESTORE_KEY = 'restore';
/** The last backup verification and the one running (backup-verify.ts). */
export const VERIFY_KEY = 'verify';
/** The second copy's state (second-copy.ts; @ziyixi/backup-copy's COPY_KEY). */
export const SECOND_COPY_KEY = 'second_copy';
/** The second copy's pull-back check (@ziyixi/backup-copy's PULL_KEY): the store's own, like the copy's. */
export const SECOND_COPY_PULL_KEY = 'second_copy_pull';
/** ops-v1's guard (guard.ts): Home's shed, which ops-v1 keeps out of backups. */
export const GUARD_KEY = 'guard';
/** The monthly restore drill's record (restore.ts; @ziyixi/backup-kit drill.ts): this object's own, like the copy's. */
export { DRILL_KEY };
/** KV keys about the backup, its verification, its second copy, the restore, its drill and the guard, not the app's data. */
export const STATE_KEYS: readonly string[] = [
  BACKUP_KEY,
  RESTORE_KEY,
  VERIFY_KEY,
  SECOND_COPY_KEY,
  SECOND_COPY_PULL_KEY,
  DRILL_KEY,
  GUARD_KEY,
];
/** delivery_totals counts deliveries by state; the deliveries triggers rebuild it as rows go in. */
export const DERIVED_TABLES: readonly string[] = ['delivery_totals'];
/**
 * The push path's tables: the subscriptions (each callback URL and signing secret) and the deliveries frozen for them.
 * A backup leaves them out, and a restore, even of an older backup that holds them, leaves them empty: a client
 * subscribes again after a restore (docs/backup.md).
 */
export const PUSH_TABLES: readonly string[] = ['subscriptions', 'deliveries'];
/** Which clients reached which connection (assistants.ts): each one's next call writes it again. */
export const SEEN_TABLES: readonly string[] = ['assistant_clients'];
const EXCLUDED_TABLES: readonly string[] = [...DERIVED_TABLES, ...PUSH_TABLES, ...SEEN_TABLES];
/**
 * Rows a backup holds that are no data, by table, as SQL a row matches (never NULL): an operation run that was refused
 * (op-runs.ts), which Ops answers on a new object too. They do not make a store non-empty, and a restore deletes them
 * before it loads; a backup still holds them, so a manifest's row counts are what its tables held.
 */
const NO_DATA_ROWS: Readonly<Record<string, string>> = { op_runs: "outcome IS 'refused'" };

type Job = NonNullable<JobState['job']>;
/** The job's state: Personal MCP's job always carries the KV family's cursor. */
export type BackupState = Omit<JobState, 'job'> & { job: (Job & { kv: NonNullable<Job['kv']> }) | null };

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  runMinute: RUN_MINUTE,
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES, kv: STATE_KEYS },
  order: 'rowid',
  noDataRows: NO_DATA_ROWS,
  kvSkip: STATE_KEYS,
  manual: true,
  around: (name, job, run) => step(`backup.${name}`, [`personal-mcp-${job}`], run),
});
/** Every table of the store but SQLite's, Cloudflare's, DERIVED_TABLES, PUSH_TABLES and SEEN_TABLES, by name. */
export const storeTables = backupJob.storeTables;
/** The first 05:23 UTC after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
export const nextRun = backupJob.nextRun;
/** The facts status and Ops report, and when the next step is due: Infinity without the binding. */
export const backupStatus = backupJob.backupStatus;
/** What backup_now (op-runs.ts) decides by, read at the moment of the decision. */
export const manualFacts = (storage: BackupStorage, bucket: R2Bucket | undefined): ManualFacts =>
  backupJob.manualFacts(storage, bucket);
/**
 * Starts the manual job of the backup_now run `runId` at once. Its caller (op-runs.ts) found no job running and the
 * store not empty in the same synchronous transaction, and arms the Alarm.
 */
export const startManual = backupJob.startManual;
/** The manual job of `runId` while it is the current job: queued until its first step plans the tables, then running. */
export const manualProgress = backupJob.manualProgress;
/**
 * Runs the step due at `now`, if any. The caller arms the Alarm for backupStatus().due; `ended` records a manual job's
 * end in the transaction that stores it.
 */
export const runBackup = (
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
  ended?: (end: ManualEnd) => void,
): Promise<void> => backupJob.runBackup(storage, bucket, now, ended);

/**
 * Ops' view (ops.ts): the counter backup_age_seconds and the last backup's time once there is one, the signals
 * backup_stale (critical) and backup_failed (warning, the last job failed). Nothing without the binding.
 */
export const backupOps = (facts: BackupFacts | null, now: number) =>
  kitBackupOps(facts, now, { critical: Severity.CRITICAL, warning: Severity.WARNING });

/**
 * Ops' view of the monthly restore drill (restore.ts): the counter restore_drill_age_hours once one passed, and the
 * warnings restore_drill_failed (the newest drill failed; its code is the metric) and restore_drill_stale (no passed
 * drill for 35 days). Nothing before the first drill.
 */
export const restoreDrillOps = (record: DrillRecord | null, now: number) =>
  drillOps(record, now, { warning: Severity.WARNING });

/**
 * What the daily backup of the SubscriptionStore holds (docs/backup.md): every table of its SQLite and every key of its
 * KV, into the private bucket `personal-mcp-backups` (binding BACKUPS). The job, the check, the second copy and their
 * operations are the apps' shared ones (@ziyixi/backup-kit: `sqlBackup`, read by rowid, with the KV family and manual
 * backups, run by the store's `storeHost`, store.ts); this module holds what is Personal MCP's: the format, what a
 * backup leaves out and the declared job that says when it runs (jobs.ts).
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`), DERIVED_TABLES, which a restore rebuilds, and
 * PUSH_TABLES and SEEN_TABLES, which a restore leaves empty; every KV key but STATE_KEYS, which describe the backup, its
 * verification, its second copy and the restore themselves, or hold ops-v1's guard (guard.ts), which ops-v1 keeps out of
 * backups. A table added later is backed up without a change here. The operation run ledger (`op_runs`) is backed up
 * too, but a refused run is no data (NO_DATA_ROWS): it never makes a store non-empty, and a restore deletes it before it
 * loads.
 */
import { BACKUP_KEY, DRILL_KEY, drillOps, type DrillRecord, sqlBackup } from '@ziyixi/backup-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { step } from '@ziyixi/tracing';
import { jobKey, ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';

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
 *     `agreements`, `agreement_versions`, `agreement_reviews`.
 * 11: which assistant runs a scheduled task, `scheduled_tasks.assistant` (schedules.ts).
 * 12: which assistant is in charge, `assistant_terms` (assistants.ts), and what each scheduled task does, `task_texts`
 *     (task-texts.ts).
 * 13: which scheduled tasks an assistant has tried, `task_trials` (trials.ts).
 * 14: without the agreements, which moved into the owner's memory (the app memory; RETIRED_TABLES).
 * 15: the one time of a reminder, `scheduled_tasks.once_at` (schedules.ts).
 * 16: the fixed times of a channel's alarms, `channel_slots` (slots.ts), and which scheduled tasks nobody set a time
 *     limit for, `scheduled_tasks.valid_default`.
 */
export const SCHEMA_VERSION = 16;
export const RESTORE_KEY = 'restore';
/** The last backup verification and the one running (@ziyixi/backup-kit). */
export const VERIFY_KEY = 'verify';
/** The second copy's state (@ziyixi/backup-copy's COPY_KEY). */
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
  jobKey(JOBS['personal-mcp-backup']),
];
/** delivery_totals counts deliveries by state; the deliveries triggers rebuild it as rows go in. */
export const DERIVED_TABLES: readonly string[] = ['delivery_totals'];
/**
 * The push path's tables: the subscriptions (each callback URL and signing secret) and the deliveries frozen for them.
 * A backup leaves them out, and a restore, even of an older backup that holds them, leaves them empty: a client
 * subscribes again after a restore (docs/backup.md).
 */
export const PUSH_TABLES: readonly string[] = ['subscriptions', 'deliveries'];
/** Tables a new store no longer has, which older backups and the store they were in still hold: a restore leaves them out. */
export const RETIRED_TABLES: readonly string[] = ['agreements', 'agreement_versions', 'agreement_reviews'];
/** Client sightings and daily tool counters (assistants.ts) describe this connection, not owner records. */
export const SEEN_TABLES: readonly string[] = ['assistant_clients', 'assistant_tool_counts'];
const EXCLUDED_TABLES: readonly string[] = [...DERIVED_TABLES, ...PUSH_TABLES, ...SEEN_TABLES];
/**
 * Rows a backup holds that are no data, by table, as SQL a row matches (never NULL): an operation run that was refused
 * (op-runs.ts), which Ops answers on a new object too. They do not make a store non-empty, and a restore deletes them
 * before it loads; a backup still holds them, so a manifest's row counts are what its tables held.
 */
const NO_DATA_ROWS: Readonly<Record<string, string>> = { op_runs: "outcome IS 'refused'" };

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['personal-mcp-backup'], kv),
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES, kv: STATE_KEYS },
  order: 'rowid',
  noDataRows: NO_DATA_ROWS,
  kvSkip: STATE_KEYS,
  manual: true,
  around: (name, job, run) => step(`backup.${name}`, [`personal-mcp-${job}`], run),
});
/**
 * Ops' view of the monthly restore drill (restore.ts): the counter restore_drill_age_hours once one passed, and the
 * warnings restore_drill_failed (the newest drill failed; its code is the metric) and restore_drill_stale (no passed
 * drill for 35 days). Nothing before the first drill.
 */
export const restoreDrillOps = (record: DrillRecord | null, now: number) =>
  drillOps(record, now, { warning: Severity.WARNING });

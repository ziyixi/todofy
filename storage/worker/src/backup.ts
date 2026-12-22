/**
 * The daily backup of StorageState (docs/backup.md): every table of its SQLite but the provider's secrets, into the
 * private bucket `storage-backups` (binding STORAGE_BACKUPS), one bounded step per Alarm of the object (state.ts). The
 * job is the apps' shared one (@ziyixi/backup-kit `sqlBackup`), without the KV family (StorageState keeps its data in
 * SQL; its KV holds only this job's, a restore's and the alarm scheduler's own state) and read by each table's primary
 * key instead of its rowid: `usage_daily` is a WITHOUT ROWID table, and the metadata rows a backup leaves out must never
 * collide with a restored row. This module holds what is Storage's: the format, what a backup leaves out, when it runs.
 *
 *   backups/<job start>/tables/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a
 *                                                         JSON array of its columns, in primary-key order
 *   backups/<job start>/manifest.json                     written after every part: a prefix without it is incomplete
 *   latest.json                                           {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-11-28T061300Z`). The manifest (storage-backup-v1) holds the
 * schema version, each table's CREATE statement, columns and primary key, and each part's rows, bytes and SHA-256.
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`) and EXCLUDED_TABLES, and every row but the metadata
 * keys in SECRET_METADATA_KEYS: the Dropbox connection (its refresh token), a pending authorization and the cursor-signing
 * key. The owner makes the first two again by connecting Dropbox, and a new object signs new continuations (old ones last
 * 24 hours anyway). A table added later is backed up without a change here; it needs a primary key.
 *
 * When it runs, is tried again and is given up is its `[[jobs]]` row (app.toml, jobs.ts; docs/jobs.md); a new or restored
 * object runs it at once. A store without rows (a new object waiting for its restore; NO_DATA_ROWS
 * do not count) writes no backup, so latest.json keeps naming real data. Each step reads synchronously, the tables with the fewest rows first,
 * until STEP_BYTES: a store that fits is one consistent snapshot (StorageState's tables fit one step), and a larger one
 * reads the next rows of its biggest tables, by primary key, in later steps. A cursor moves only after its part is
 * stored, so a failed step repeats from there and overwrites the same keys. MAX_ERRORS failed steps in a row fail
 * the try; the next one starts over. A job never touches another backup; after its manifest, all but the newest KEEP complete backups are deleted with every
 * incomplete prefix older than it.
 *
 * Only the Alarm calls R2. Logs carry keys, counts and codes only, never row content.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  BACKUP_CONTINUE_MS,
  BACKUP_ERROR_RETRY_MS,
  BACKUP_KEEP,
  BACKUP_STEP_BYTES,
  type BackupFacts,
  backupOps as kitBackupOps,
  type StoreTable as KitStoreTable,
  sqlBackup,
} from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';

export {
  BACKUP_KEY,
  BACKUP_STALE_MS,
  LATEST,
  MANIFEST,
  rowLine,
  timestamp,
  type BackupFacts,
  type BackupPart,
  type BackupState,
  type BackupStorage,
} from '@ziyixi/backup-kit';

export const BACKUP_FORMAT = 'storage-backup-v1';
/**
 * StorageState's schema. Bump it with any table or column change (test/runtime/backup.test.ts pins the tables). 2: the
 * manifest cleanup's `cleanup_batches` and `cleanup_entries` and the namespaces' `cleanup` switch; a version 1 backup
 * restores into it. 3: the bytes per day, `namespace_days`. 4: the writes per day, `write_days`. An older backup restores
 * with the later tables empty.
 */
export const SCHEMA_VERSION = 4;
/** Complete backups kept, the new one included. */
export const KEEP = BACKUP_KEEP;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const STEP_BYTES = BACKUP_STEP_BYTES;
/** While a job runs, the next step comes this soon; after a failed step, ERROR_RETRY_MS. */
export const CONTINUE_MS = BACKUP_CONTINUE_MS;
export const ERROR_RETRY_MS = BACKUP_ERROR_RETRY_MS;
/** Tables a backup leaves out and a restore does not fill; none today. */
export const EXCLUDED_TABLES: readonly string[] = [];
/** Metadata rows a backup leaves out: the provider's refresh token, a pending authorization, the cursor-signing key. */
export const SECRET_METADATA_KEYS: readonly string[] = ['connection', 'pending', 'cursor_key'];
/** The rows of a table a backup holds: SQL a row must match, by table. */
const ROW_FILTERS: Readonly<Record<string, string>> = {
  metadata: `key NOT IN (${SECRET_METADATA_KEYS.map((key) => `'${key}'`).join(',')})`,
};
/** Metadata a new object has once Dropbox is connected (store.ts `installConnection`) and used: of that connection, or
 * of the listing of its App folder. */
const CONNECTED_METADATA: readonly string[] = [
  'app_key',
  'provider_error',
  'last_success',
  'last_write_success',
  'space',
  'object_scan',
  'quota_scan',
  'quota_reconciled',
];
/**
 * Rows a backup holds that are no data, by table, as SQL a row matches (never NULL): what a new object has before its
 * backup is back. A connection's own metadata, since on a new account the owner connects Dropbox first and the backup
 * comes from there; an operation run that was refused (op-runs.ts), which Ops answers on a new object too; a backup
 * client's failed call, in the counters and the recent failures (usage.ts); and the empty tier-A row an upload's start
 * makes (quota.ts startTier), with that day's zero total (keepDay) and a day of failures alone in the daily history
 * (write-days.ts). They do not make a store non-empty, and a restore deletes them before it loads; a backup still holds
 * them, so a manifest's row counts stay what they were.
 */
const NO_DATA_ROWS: Readonly<Record<string, string>> = {
  op_runs: "outcome IS 'refused'",
  usage_daily: "outcome = 'failed'",
  recent_failures: 'TRUE',
  metadata: `key IN (${['failure_sequence', ...CONNECTED_METADATA].map((key) => `'${key}'`).join(',')})`,
  namespaces: "tier = 'a' AND bytes = 0 AND scan_written = 0 AND reconcile_time = 0 AND cleanup = 0",
  namespace_days: 'bytes = 0',
  write_days: 'objects = 0',
};

/** A table of the store, with its primary key: a backup reads it in key order. */
export type StoreTable = KitStoreTable & { key: string[] };

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['storage-backup'], kv),
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES, metadata_keys: SECRET_METADATA_KEYS },
  order: 'key',
  rowFilters: ROW_FILTERS,
  noDataRows: NO_DATA_ROWS,
  around: (name, job, run) => step(`backup.${name}`, [`storage-${job}`], run),
});
/** Every table of the store but SQLite's, Cloudflare's and EXCLUDED_TABLES, by name, with its primary key. */
export const storeTables = (sql: SqlStorage): StoreTable[] => backupJob.storeTables(sql) as StoreTable[];
/** No row in any table a backup holds but NO_DATA_ROWS: a new object (its own cursor-signing key aside), which a restore
 * may fill. */
export const storeIsEmpty = backupJob.storeIsEmpty;
/** The facts Ops and GetBackupStatus report, and when the next step is due: Infinity without the binding. */
export const backupStatus = backupJob.backupStatus;

/**
 * Ops' view (ops-status.ts): the counter backup_age_seconds and the last backup's time once there is one, the signals
 * backup_stale (critical) and backup_failed (warning, the last job failed). Nothing without the binding.
 */
export const backupOps = (facts: BackupFacts | null, now: number) =>
  kitBackupOps(facts, now, { critical: Severity.CRITICAL, warning: Severity.WARNING });

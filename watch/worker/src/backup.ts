/**
 * What the daily backup of WatchState holds (../../docs/backup.md): the tables of its SQLite, and every page text and
 * picture its snapshots name in `watch-evidence`, into the private bucket `watch-backups` (binding BACKUPS). The job, the
 * copies of those files, the second copy and backup_now are the apps' shared ones (@ziyixi/backup-kit: `sqlBackup`, read
 * by primary key, with files and manual backups, run by the object's `storeHost`, state.ts); this module holds what is
 * Watch's: the format, the tables left out, the rows that are no data, the files' keys and the declared job that says
 * when it runs (jobs.ts).
 *
 * While a job copies the store the scheduler waits and every write is refused (BACKUP_RUNNING), so the backup is one
 * moment of the rows and of the files they name. A key never names two contents: a capture's is new for each capture, a
 * picture's is its hash.
 */
import { type SqlBackup, sqlBackup } from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION } from './store.ts';

/** 2: the kit's manifest. A backup of version 1 is read by the releases that made it (docs/backup.md). */
export const BACKUP_FORMAT = 'watch-backup-v2';
/** The store's schema version is its own: a restore loads into the tables this release made. */
const DATA_META = "key != 'schema_version'";
/** The tables no backup holds: fifteen-minute copies of a site, never read after that. */
export const EXCLUDED_TABLES = ['previews', 'captures'];
/**
 * Rows a new object that found no backup gets by itself, or from a page the owner previews, by table, as SQL a row
 * matches. A store with nothing else has no watch and nothing a watch made: no job backs it up (its empty copy would
 * only push out a good one), and a restore deletes these rows before it loads.
 */
const NO_DATA_ROWS: Readonly<Record<string, string>> = {
  meta: DATA_META,
  ...Object.fromEntries(
    [
      'blocks',
      'check_hours',
      'evidence_deletions',
      'hosts',
      'ledger',
      'op_runs',
      'requests',
      'robots',
      'url_fetches',
      'watch_hours',
    ].map((table) => [table, 'TRUE']),
  ),
};

/** The files the store's complete snapshots name after `after`, in order. */
function evidenceKeys(sql: SqlStorage, after: string, limit: number): string[] {
  return sql
    .exec<{ key: string }>(
      `SELECT key FROM (SELECT object_key AS key FROM evidence_snapshots WHERE ready = 1
         UNION SELECT image_key AS key FROM evidence_snapshots WHERE ready = 1 AND image_key != '')
       WHERE key > ? ORDER BY key LIMIT ?`,
      after,
      limit,
    )
    .toArray()
    .map((row) => row.key);
}

/** The object's backup; `evidence` is where the files are (EVIDENCE_STORE). */
export function watchBackup(evidence: R2Bucket | undefined): SqlBackup {
  return sqlBackup({
    format: BACKUP_FORMAT,
    schemaVersion: SCHEMA_VERSION,
    clock: (kv) => new ScheduledJob(JOBS['watch-backup'], kv),
    excludedTables: EXCLUDED_TABLES,
    excluded: { tables: EXCLUDED_TABLES, meta_keys: ['schema_version'] },
    order: 'key',
    rowFilters: { meta: DATA_META },
    noDataRows: NO_DATA_ROWS,
    files: { bucket: evidence, keys: evidenceKeys },
    manual: true,
    around: (name, job, run) => step(`backup.${name}`, [`watch-${job}`], run),
  });
}

/**
 * What the daily backup of MailsortState holds (../../docs/backup.md): every table of its SQLite, into the private bucket
 * `mailsort-backups` (binding BACKUPS). The job, its second copy and backup_now are the apps' shared ones
 * (@ziyixi/backup-kit: `sqlBackup`, read by primary key, with manual backups, run by the object's `storeHost`,
 * state.ts); this module holds what is Mailsort's: the format, the rows that are no data and the declared job that says
 * when it runs (jobs.ts).
 *
 * A table a later release adds is backed up without a change here. The store's schema version is its own: no backup
 * holds it, so a restore loads into the tables this release made.
 */
import { sqlBackup } from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION } from './store.ts';

/** 2: the kit's manifest. A backup of version 1 is read by the releases that made it (docs/backup.md). */
export const BACKUP_FORMAT = 'mailsort-backup-v2';
const DATA_META = "key != 'schema_version'";
/**
 * Rows a new object that found no backup fills by itself before its setup, by table, as SQL a row matches: history
 * registration, counters, request IDs, and the operation runs Home had refused there. They do not make a store non-empty
 * (which no job backs up: its empty copy would only push out a good one), and a restore the owner still starts then
 * deletes them before it loads.
 */
const NO_DATA_ROWS: Readonly<Record<string, string>> = {
  meta: DATA_META,
  op_runs: 'TRUE',
  pending: 'TRUE',
  requests: 'TRUE',
  usage: 'TRUE',
};

export const backupJob = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['mailsort-backup'], kv),
  excludedTables: [],
  excluded: { meta_keys: ['schema_version'] },
  order: 'key',
  rowFilters: { meta: DATA_META },
  noDataRows: NO_DATA_ROWS,
  manual: true,
  around: (name, job, run) => step(`backup.${name}`, [`mailsort-${job}`], run),
});

/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones
 * (@ziyixi/backup-kit, @ziyixi/backup-copy): the private bucket `api-backups` gets the programs once a day, the Dropbox
 * namespace `api-copies` the same. A backup holds the digests of the keys, never a key, a call or an answer.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { PASSING_TABLES, SCHEMA_VERSION, Store } from './store.ts';

export const BACKUP_FORMAT = 'api-backup-v1';
/** The `meta` row a new object makes itself. */
const OWN_META = 'schema_version';

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['api-backup'], kv),
  excludedTables: PASSING_TABLES,
  excluded: { tables: PASSING_TABLES, meta_keys: [OWN_META] },
  order: 'key',
  rowFilters: { meta: `key != '${OWN_META}'` },
  around: (name, id, run) => step(`backup.${name}`, [`api-${id}`], run),
});
const restore = sqlRestore(job, {
  finish: (sql) => {
    new Store(sql).stopEveryProgram();
  },
});

export function apiBackup(storage: BackupStorage, bucket: R2Bucket, copies: BackupObjects | undefined): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

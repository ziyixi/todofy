/**
 * The daily backup, its second copy and the restore (../../docs/design.md):
 * @ziyixi/backup-kit writes the SQLite tables into `flows-backups`; @ziyixi/backup-copy mirrors them into Storage's
 * Dropbox namespace `flows-copies`. After a restore, polling flows advance their window to the restore time so older
 * changes are never replayed.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION, Store } from './store.ts';

export const BACKUP_FORMAT = 'flows-backup-v1';
const EXCLUDED_META = 'schema_version';

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['flows-backup'], kv),
  excludedTables: [],
  excluded: { tables: [], meta_keys: [EXCLUDED_META] },
  order: 'key',
  rowFilters: { meta: `key != '${EXCLUDED_META}'` },
  around: (name, id, run) => step(`backup.${name}`, [`flows-${id}`], run),
});

const restore = sqlRestore(job, {
  finish: (sql, _state, now) => {
    const store = new Store(sql);
    store.afterRestore(now);
  },
});

export function flowsBackup(storage: BackupStorage, bucket: R2Bucket, copies: BackupObjects | undefined): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

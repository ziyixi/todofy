/**
 * The backup of the archive's index, its second copy and the restore (../../docs/storage.md), all of them the apps'
 * shared ones: @ziyixi/backup-kit writes the index every day into the bucket and names the archive's files in the
 * manifest; @ziyixi/backup-copy copies both into the Dropbox namespace `traces-copies` through Storage, which restores
 * that copy every month as its drill. The object restores itself (`storeHost`).
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { LIVE_TABLES, SCHEMA_VERSION } from './store.ts';

export const BACKUP_FORMAT = 'traces-backup-v1';

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['traces-backup'], kv),
  excludedTables: LIVE_TABLES,
  excluded: { tables: LIVE_TABLES },
  order: 'key',
  evidence: (sql) =>
    sql
      .exec<{
        key: string;
        rows: number;
        bytes: number;
        sha256: string;
      }>('SELECT key, rows, bytes, sha256 FROM archive ORDER BY day, part')
      .toArray(),
});
const restore = sqlRestore(job);

export function indexBackup(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

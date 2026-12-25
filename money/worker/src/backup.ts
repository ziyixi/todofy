/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones
 * (@ziyixi/backup-kit, @ziyixi/backup-copy): the private bucket `money-backups` gets every table once a day, the Dropbox
 * namespace `money-copies` the same. Without the bucket nothing is ever due.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION } from './store.ts';

export const BACKUP_FORMAT = 'money-backup-v1';
/** Tables backed up and verified by key (transactions, net_worth, account_balances, meta). */
export const BACKED_UP_TABLES: readonly string[] = ['account_balances', 'meta', 'net_worth', 'transactions'];
/** Request IDs are answered again for a day only: no data. */
const EXCLUDED_TABLES: readonly string[] = ['requests'];
/** `meta` rows a backup leaves out: the store's own version, which a new object has too, and the last refusal. */
const EXCLUDED_META: readonly string[] = ['refusal', 'schema_version'];

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['money-backup'], kv),
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES, meta_keys: EXCLUDED_META },
  order: 'key',
  rowFilters: { meta: `key NOT IN (${EXCLUDED_META.map((key) => `'${key}'`).join(',')})` },
  around: (name, id, run) => step(`backup.${name}`, [`money-${id}`], run),
});
const restore = sqlRestore(job);

export function moneyBackup(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

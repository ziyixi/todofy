/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones
 * (@ziyixi/backup-kit, @ziyixi/backup-copy): the private bucket `money-backups` gets every table once a day, the Dropbox
 * namespace `money-copies` the same. Without the bucket nothing is ever due.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage, type SqlRestore } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION } from './store.ts';

export const BACKUP_FORMAT = 'money-backup-v1';
/** Tables backed up and verified by key (transactions, net_worth, account_balances, account_holdings, meta). */
export const BACKED_UP_TABLES: readonly string[] = [
  'account_balances',
  'account_holdings',
  'meta',
  'net_worth',
  'transactions',
];
/** Ephemeral tables omitted from backups: request-ID replay cache and staged balance import scratch tables. */
const EXCLUDED_TABLES: readonly string[] = ['balance_import_sessions', 'balance_import_staging', 'requests'];
/** `meta` rows a backup leaves out: the store's own version, which a new object has too, and the last refusal. */
const EXCLUDED_META: readonly string[] = ['refusal', 'schema_version'];
/** Schema v3 backed up `account_balances` under its 3-column key before `kind` joined the primary key in v4. */
const V3_BALANCE_KEY = ['day', 'account', 'account_ending'];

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
const currentRestore = sqlRestore(job);
const v3Restore = sqlRestore({
  ...job,
  storeTables: (sql) =>
    job
      .storeTables(sql)
      .map((table) => (table.name === 'account_balances' ? { ...table, key: V3_BALANCE_KEY } : table)),
});
const restore: SqlRestore = {
  ...currentRestore,
  async startRestore(storage, bucket, named, now, options) {
    const started = await currentRestore.startRestore(storage, bucket, named, now, options);
    if (!started.ok && started.code === 'backup_unsupported' && started.table === 'account_balances') {
      return v3Restore.startRestore(storage, bucket, named, now, options);
    }
    return started;
  },
};

export function moneyBackup(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

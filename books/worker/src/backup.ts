/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones:
 * @ziyixi/backup-kit writes the tables into the private bucket `books-backups` and names the owner's own files there in
 * the manifest; @ziyixi/backup-copy copies both into the Dropbox namespace `books-copies` through Storage, each file
 * once, which restores that copy every month as its drill. The object restores itself (`storeHost`). The converted books
 * are in no backup: after a restore every book goes back to the converter.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { fileless } from './fetch.ts';
import { partKey } from './files.ts';
import { JOBS } from './jobs.ts';
import { DERIVED_TABLES, SCHEMA_VERSION, Store } from './store.ts';

export const BACKUP_FORMAT = 'books-backup-v1';
/** More conversions than a book has between two backups: a device may still keep one that the backup does not know. */
const REVISIONS_SKIPPED = 100;
/** `meta` rows a backup leaves out: the store's own version, which a new object has too. */
const EXCLUDED_META = 'schema_version';
/** What a converter that only asks for work leaves in an empty shelf: no reason to refuse a copy that comes later. */
const NO_DATA_ROWS = { meta: "key = 'converter_edition'" };

/** The owner's files as the manifest names them, once each is whole: a part on its way may still be sent again. */
function originals(sql: SqlStorage) {
  return sql
    .exec<{ book: string; part: number; bytes: number; sha256: string }>(
      `SELECT book, part, bytes, sha256 FROM parts
        WHERE book IN (SELECT id FROM books WHERE state != ?) ORDER BY book, part`,
      State.UPLOADING,
    )
    .toArray()
    .map(({ book, part, bytes, sha256 }) => ({ key: partKey(book, part), rows: 0, bytes, sha256 }));
}

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['books-backup'], kv),
  excludedTables: DERIVED_TABLES,
  excluded: { tables: DERIVED_TABLES, meta_keys: [EXCLUDED_META] },
  order: 'key',
  rowFilters: { meta: `key != '${EXCLUDED_META}'` },
  noDataRows: NO_DATA_ROWS,
  evidence: originals,
  around: (name, id, run) => step(`backup.${name}`, [`books-${id}`], run),
});
const restore = sqlRestore(job, {
  // The converted files are not in the backup, nor is what the converter was doing, nor a file that was on its way.
  finish: (sql, _state, now) => {
    const store = new Store(sql);
    for (const known of store.books()) {
      const book = { ...known, revisions: known.revisions + REVISIONS_SKIPPED };
      if (book.state === State.UPLOADING) store.dropParts(book.id);
      if (book.state === State.UPLOADING || fileless(book)) store.putBook(book);
      else store.enqueue({ ...book, revision: 0, indexed: 0 }, now);
    }
  },
});

export function shelfBackup(storage: BackupStorage, bucket: R2Bucket, copies: BackupObjects | undefined): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

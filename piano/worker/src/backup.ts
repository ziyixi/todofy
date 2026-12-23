/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones
 * (@ziyixi/backup-kit, @ziyixi/backup-copy). The private bucket `piano-backups` gets every table once a day and holds the
 * owner's files, which the manifest names; the Dropbox namespace `piano-copies` gets both, each file once.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage, type SqlBackupConfig } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { Piece_State as State } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { partKey } from '@ziyixi/worker-kit/file-parts';
import { filesPrefix } from './files.ts';
import { JOBS } from './jobs.ts';
import { OWN_META, SCHEMA_VERSION, Store, type PartRow } from './store.ts';

export const BACKUP_FORMAT = 'piano-backup-v1';

/** The owner's files as the manifest names them, once a piece has all of them: a part on its way may still change. */
const scores: NonNullable<SqlBackupConfig['evidence']> = (sql) =>
  sql
    .exec<PartRow & { piece: string }>(
      `SELECT parts.* FROM parts JOIN pieces ON pieces.id = parts.piece WHERE pieces.state = ? ORDER BY piece, part`,
      State.READY,
    )
    .toArray()
    .map(({ piece, part, bytes, sha256 }) => ({ key: partKey(filesPrefix(piece), part), rows: 0, bytes, sha256 }));

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['piano-backup'], kv),
  excludedTables: [],
  excluded: { tables: [], meta_keys: OWN_META },
  order: 'key',
  rowFilters: { meta: `key NOT IN ('${OWN_META.join("', '")}')` },
  evidence: scores,
  around: (name, id, run) => step(`backup.${name}`, [`piano-${id}`], run),
});
const restore = sqlRestore(job, {
  finish(sql) {
    const store = new Store(sql);
    // No backup holds a part of files on their way: the page sends those again.
    store.forgetPartsOnTheWay();
    // Revisions go on from the backup's, and soon would be numbers the devices know for other notes: a store of another
    // name has every device send what it holds.
    store.rename();
  },
});

export function pianoBackup(storage: BackupStorage, bucket: R2Bucket, copies: BackupObjects | undefined): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}

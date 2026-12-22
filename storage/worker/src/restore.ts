/**
 * The restore of a backup (backup.ts; docs/backup.md) into this StorageState, from its own STORAGE_BACKUPS bucket: the
 * apps' shared engine (@ziyixi/backup-kit `sqlRestore`, by primary key, without the KV family) with Storage's answers.
 * An empty store starts it by itself (own-backup.ts); the owner may name an older backup with RestoreBackup (owner.ts,
 * behind Access, Origin and CSRF like every owner write). It goes only into an empty store: a new object, which holds
 * nothing but its own cursor-signing key, the connection the owner made and rows that are no data (backup.ts), which the
 * start deletes. Until it is done, StorageState refuses every other request (RESTORE_RUNNING), application requests and
 * the Dropbox callback included, Ops answers no operation run (`unavailable`), and its Alarm runs nothing else.
 *
 * One bounded step per Alarm, a second apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES of rows
 * from at most RESTORE_STEP_PARTS parts. Each part is read from R2 and checked against the manifest's SHA-256 and row
 * count, then its rows go in, are read back by their primary keys and compared byte for byte, and the cursor moves, all
 * in one transaction: a failed step repeats the part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail
 * the restore; it resumes an hour later, or with the owner's same call.
 *
 * The last step verifies every table's rows (those a backup holds) against the manifest and writes that to the status;
 * then the store backs itself up at once. The backup holds no Dropbox connection, only what the old account knew of its
 * own: a connection made here stays and is installed anew over that. The application keys, tiers, the quota and the
 * counters are as the backup holds them; the owner of a store restored before Dropbox was connected connects it then.
 */
import {
  DRILL_OBJECT,
  drillDue,
  drillRecord,
  drillTick,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  sqlRestore,
  startDrill,
  type DrillScratch,
  type RestoreState,
} from '@ziyixi/backup-kit';
import { backupJob, backupStatus, SECRET_METADATA_KEYS, type BackupStorage } from './backup.ts';
import { installConnection, Store } from './store.ts';

export { RESTORE_MAX_ERRORS, RESTORE_RETRY_MS, type RestoreState };
/**
 * Storage's own monthly drill (@ziyixi/backup-kit drill.ts; docs/restore-drill.md "Storage's own backup"), under names
 * that keep it apart from drill.ts, the drill of the copies Storage holds: its scratch object, its record in the KV and
 * the routed object's call to the scratch.
 */
export {
  DRILL_OBJECT as OWN_DRILL_OBJECT,
  drillRecord as ownDrillRecord,
  drillTick as ownDrillTick,
  type DrillScratch as OwnDrillScratch,
};

/** RestoreBackup's refusals; owner.ts maps each to its reason. */
export type RestoreRefusal =
  'invalid_backup' | 'backup_not_found' | 'backup_unsupported' | 'store_not_empty' | 'restore_running';
export type StartedRestore = { readonly ok: true } | { readonly ok: false; readonly code: RestoreRefusal };

const restore = sqlRestore(backupJob, {
  finish(sql) {
    const store = new Store(sql);
    const connection = store.connection();
    if (connection !== null) installConnection(store, connection);
  },
});

/**
 * restoreUnfinished: a restore that has not finished, failed included; StorageState refuses other requests until it is
 * done. restoreProgress: parts loaded and in the backup.
 */
export const { restoreState, restoreUnfinished, restoreProgress, restoreStep } = restore;

/**
 * The store as Dropbox (dropbox.ts) keeps its connection in it. While a restore fills the tables only the connection
 * itself is written: any other row, of a call that ends late, would meet the backup's own and stop the restore for good.
 */
export function connectionStore(
  store: Store,
  storage: Pick<BackupStorage, 'kv'>,
): Pick<Store, 'get' | 'set' | 'delete' | 'connection'> {
  return {
    get: (key) => store.get(key),
    set: (key, value) => {
      if (SECRET_METADATA_KEYS.includes(key) || !restore.restoreUnfinished(storage)) store.set(key, value);
    },
    delete: (key) => {
      store.delete(key);
    },
    connection: () => store.connection(),
  };
}

/**
 * Starts (or resumes) the restore of `named`, a prefix like `backups/2026-11-28T061300Z/`, or of the newest complete
 * one (latest.json) when it is empty: only into an empty store, from a complete backup whose tables, primary keys and
 * columns this release has. The caller arms the Alarm when it starts.
 */
export async function startRestore(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  named: string,
  now: number,
): Promise<StartedRestore> {
  const started = await restore.startRestore(storage, bucket, named, now);
  if (started.ok) return { ok: true };
  return { ok: false, code: started.code === 'backup_unreadable' ? 'backup_unsupported' : started.code };
}

/**
 * In the scratch object OWN_DRILL_OBJECT only: starts (or resumes) a drill of the newest complete backup, restored by
 * this same restore into that empty object; null, or the start's refusal. The caller arms the scratch's Alarm on null.
 */
export function startOwnDrill(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
): Promise<string | null> {
  return startDrill(restore, storage, bucket, now);
}

/** When the routed object's next call to its drill's scratch is due: never before its first complete backup. */
export function ownDrillDue(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): number {
  if ((backupStatus(storage, bucket).facts?.last_backup_at ?? null) === null) return Infinity;
  return drillDue(drillRecord(storage.kv), now);
}

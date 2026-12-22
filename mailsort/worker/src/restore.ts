/**
 * The restore of a daily backup (backup.ts; ../../docs/backup.md "Restore") into this object, from its own BACKUPS
 * bucket: the apps' shared engine (@ziyixi/backup-kit `sqlRestore`) with Mailsort's fresh start. The owner starts it with
 * BackupService's RestoreBackup (common.backup.v1, api.ts), behind the Worker's Access, Origin and CSRF checks, and only
 * into a store that holds none of the owner's records. Until it is done every other mutation is refused
 * (RESTORE_RUNNING), Ops answers no operation run (`unavailable`), and neither the pipeline nor the backup runs; then the
 * store backs itself up at once.
 *
 * The monthly drill is the same restore of the newest complete backup into the scratch object DRILL_OBJECT, emptied at
 * its end: the scratch never runs the pipeline or a backup.
 */
import { type BackupStorage, drillDue, drillRecord, sqlRestore, startDrill } from '@ziyixi/backup-kit';
import { backupJob } from './backup.ts';
import { Store } from './store.ts';
import { endUnread } from './unread.ts';
import { abandonInFlight } from './writes.ts';

/**
 * Makes the restored state safe for the pipeline, in the last step's transaction: writes in flight become history and
 * nothing is sent to Gmail again, an unfinished unread batch ends, and the Gmail history cursor is dropped, so intake
 * resumes from the mailbox's current state and label changes made since the backup are never read as the owner's
 * feedback.
 */
function freshStart(sql: SqlStorage): void {
  const store = new Store(sql);
  abandonInFlight(store, 'restored');
  endUnread(store);
  store.deleteMeta('history_cursor');
}

const restore = sqlRestore(backupJob, { finish: freshStart });

/** restoreUnfinished: a restore that has not finished, failed included, or a drill's scratch. */
export const { restoreProgress, restoreState, restoreStep, restoreUnfinished, startRestore } = restore;

/** In the drill's scratch: starts (or resumes) a drill of the newest complete backup; null, or the start's refusal. */
export function startStoreDrill(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
): Promise<string | null> {
  return startDrill(restore, storage, bucket, now);
}

/** When the store's next call to its drill's scratch is due: never before its first complete backup. */
export function storeDrillDue(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): number {
  if ((backupJob.backupStatus(storage, bucket).facts?.last_backup_at ?? null) === null) return Infinity;
  return drillDue(drillRecord(storage.kv), now);
}

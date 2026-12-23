/**
 * The restore of a daily backup (backup.ts; ../../docs/backup.md "Restore") into this object, from its own BACKUPS
 * bucket: the apps' shared engine (@ziyixi/backup-kit `sqlRestore`), which puts the page texts and pictures back first
 * and then loads the rows, with Watch's fresh start. A store with no watch and nothing a watch made restores the newest
 * one by itself (`storeHost`, state.ts); the owner may name another with BackupService's RestoreBackup (common.backup.v1),
 * behind the Worker's Access, Origin and CSRF checks (never the private service binding). Until that is settled every
 * other write is refused (RESTORE_RUNNING), Ops answers no operation run (`unavailable`), and neither the scheduler nor
 * the backup runs; then the store backs itself up at once.
 *
 * The monthly drill is the same restore of the newest complete backup into the scratch object DRILL_OBJECT, emptied at
 * its end. It writes nothing into the evidence bucket: it reads and checks every copy.
 */
import { type SqlBackup, type SqlRestore, sqlRestore } from '@ziyixi/backup-kit';
import { settleOutbox } from '@ziyixi/notify-kit';
import { Store } from './store.ts';

/**
 * How far the event feed's sequence moves after a restore: more events than the app makes in centuries (a few
 * thousand a day at its bounds), so every position saved before the restore is below the new floor.
 */
export const RESTORE_SEQUENCE_GAP = 2 ** 32;

/**
 * Keeps the old state from acting again, in the last step's transaction: every notification and task request not sent
 * yet is settled without sending (the changes stay in the inbox), and the event feed's sequence moves ahead with its
 * floor, so a reader's saved position expires (CURSOR_EXPIRED: one gap, then a new baseline) and no new event repeats a
 * sequence it saw.
 */
function freshStart(sql: SqlStorage, now: number): void {
  const store = new Store(sql);
  store.run(`UPDATE notifications SET delivered_at = ? WHERE delivered_at IS NULL`, now);
  settleOutbox(store, now);
  const head = store.one<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'notifications'`)?.seq ?? 0;
  const moved = head + RESTORE_SEQUENCE_GAP;
  store.run(`DELETE FROM sqlite_sequence WHERE name = 'notifications'`);
  store.run(`INSERT INTO sqlite_sequence (name, seq) VALUES ('notifications', CAST(? AS INTEGER))`, moved);
  store.setMeta('watch_events_floor', String(moved));
}

export function watchRestore(backup: SqlBackup): SqlRestore {
  return sqlRestore(backup, {
    finish: (sql, _state, now) => {
      freshStart(sql, now);
    },
  });
}

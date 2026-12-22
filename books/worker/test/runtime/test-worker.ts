/**
 * The Worker as it ships, its object with three more calls for the tests: `startBackup` brings the daily job forward,
 * `loseEverything` leaves the object as a new account's would be, empty and without a job's state, and `shift` makes
 * what the shelf remembers that many milliseconds older.
 */
import { BACKUP_KEY } from '@ziyixi/backup-kit';
import { BooksState as ShippedState } from '../../src/state.ts';

export { default, Ops } from '../../src/index.ts';

const TABLES = ['books', 'parts', 'places', 'stretches', 'marks', 'reading_days', 'leftovers', 'jobs', 'passages'];

export class BooksState extends ShippedState {
  async startBackup(): Promise<void> {
    this.ctx.storage.kv.delete(BACKUP_KEY);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async loseEverything(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    for (const [key] of this.ctx.storage.kv.list()) this.ctx.storage.kv.delete(key);
    for (const table of TABLES) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    this.ctx.storage.sql.exec(`DELETE FROM meta WHERE key != 'schema_version'`);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async shift(ms: number): Promise<void> {
    this.ctx.storage.sql.exec(`UPDATE books SET deleted_at = deleted_at - ? WHERE deleted_at IS NOT NULL`, ms);
    this.ctx.storage.sql.exec(`UPDATE leftovers SET due_at = due_at - ?`, ms);
    this.ctx.storage.sql.exec(`UPDATE jobs SET lease_until = lease_until - ?, queued_at = queued_at - ?`, ms, ms);
    await this.ctx.storage.setAlarm(Date.now());
  }
}

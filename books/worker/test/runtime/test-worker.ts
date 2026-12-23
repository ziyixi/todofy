/**
 * The Worker as it ships, its object with three more calls for the tests: `startBackup` owes one more daily job now,
 * `loseEverything` leaves the object as a new account's would be, empty and without a job's state, and `shift` makes
 * what the shelf remembers that many milliseconds older.
 */
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from '../../src/jobs.ts';
import { BooksState as ShippedState } from '../../src/state.ts';

export { BooksApi, default, Ops } from '../../src/index.ts';

const TABLES = [
  'books',
  'parts',
  'sources',
  'readings',
  'places',
  'stretches',
  'marks',
  'reading_days',
  'leftovers',
  'jobs',
  'passages',
  'requests',
];

export class BooksState extends ShippedState {
  async startBackup(): Promise<void> {
    new ScheduledJob(JOBS['books-backup'], this.ctx.storage.kv).owe(Date.now());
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
    this.ctx.storage.sql.exec(`UPDATE sources SET due_at = due_at - ?`, ms);
    this.ctx.storage.sql.exec(`UPDATE jobs SET lease_until = lease_until - ?, queued_at = queued_at - ?`, ms, ms);
    this.ctx.storage.sql.exec(`UPDATE jobs SET away_since = away_since - ? WHERE away_since > 0`, ms);
    this.ctx.storage.sql.exec(`UPDATE requests SET at = at - ?`, ms);
    this.ctx.storage.sql.exec(`UPDATE meta SET value = value - ? WHERE key = 'converter_seen'`, ms);
    await this.ctx.storage.setAlarm(Date.now());
  }
}

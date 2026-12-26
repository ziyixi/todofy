/**
 * The Worker as it ships, its object with additional calls for the tests: `startBackup` owes one more daily job now,
 * `loseEverything` leaves the object as a new account's would be, empty and without a job's state, and `shift` makes
 * what the shelf remembers that many milliseconds older. The failure probe measures the next alarm after a rejected step.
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
  async failedStepDelay(): Promise<number | null> {
    const backup = this['backup'];
    const original = backup.step;
    let attemptedAt = 0;
    await this.ctx.storage.deleteAlarm();
    try {
      backup.step = (now) => {
        attemptedAt = now;
        return Promise.reject(new Error('synthetic unavailable bucket'));
      };
      await this.alarm();
      const next = await this.ctx.storage.getAlarm();
      return next === null ? null : next - attemptedAt;
    } finally {
      backup.step = original;
    }
  }

  async startBackup(): Promise<void> {
    // The first look may have completed this minute's 07:29 UTC slot on the empty shelf. A job can
    // be owed only once a minute. Advance the fixture one minute, with its alarms, before asking.
    const minute = 60_000;
    const now = Date.now.bind(Date);
    const { storage } = this.ctx;
    const arm = storage.setAlarm.bind(storage);
    const alarm = storage.getAlarm.bind(storage);
    Date.now = () => now() + minute;
    storage.setAlarm = (at, options) => arm(Number(at) - minute, options);
    storage.getAlarm = async (options) => {
      const at = await alarm(options);
      return at === null ? null : at + minute;
    };
    new ScheduledJob(JOBS['books-backup'], storage.kv).owe(Date.now());
    await storage.setAlarm(Date.now());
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

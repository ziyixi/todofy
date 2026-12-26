/** The Worker as it ships; its object lets the tests turn its clock, run the backup now and lose its data. */
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from '../../src/jobs.ts';
import { PianoState as Shipped } from '../../src/state.ts';

export { default, Ops } from '../../src/index.ts';

export class PianoState extends Shipped {
  private async wake(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** One more daily backup is owed now. */
  async startBackup(): Promise<void> {
    new ScheduledJob(JOBS['piano-backup'], this.ctx.storage.kv).owe(Date.now());
    await this.wake();
  }

  /** Deliver an Alarm with one failed Storage read, with the backup already due. */
  async retryDelay(): Promise<number | null> {
    const { storage } = this.ctx;
    await storage.deleteAlarm();
    const realNow = Date.now;
    const now = realNow();
    new ScheduledJob(JOBS['piano-backup'], storage.kv).owe(now);
    Object.defineProperty(storage.kv, 'get', {
      configurable: true,
      value() {
        Reflect.deleteProperty(storage.kv, 'get');
        throw new Error('synthetic read failure');
      },
    });
    Date.now = () => now;
    try {
      await this.alarm();
      const retry = await storage.getAlarm();
      return retry === null ? null : retry - now;
    } finally {
      Date.now = realNow;
    }
  }

  /** What was deleted, or is on its way, is `days` days older. */
  async pass(days: number): Promise<void> {
    const ms = days * 86_400_000;
    const { sql } = this.ctx.storage;
    sql.exec(`UPDATE pieces SET deleted_at = deleted_at - ?, updated_at = updated_at - ?`, ms, ms);
    sql.exec(`UPDATE leftovers SET due_at = due_at - ?`, ms);
    await this.wake();
  }

  /** The object is a new account's: its tables are there and empty, and no job has a state. */
  async loseEverything(): Promise<void> {
    const { kv, sql } = this.ctx.storage;
    for (const [key] of [...kv.list()]) kv.delete(key);
    const tables = sql.exec<{ name: string }>(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'`,
    );
    for (const { name } of tables.toArray())
      sql.exec(name === 'meta' ? `DELETE FROM meta WHERE key != 'schema_version'` : `DELETE FROM ${name}`);
    await this.wake();
  }
}

/** The Worker as it ships; its object lets the tests turn its clock, run the backup now and lose its data. */
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from '../../src/jobs.ts';
import { MemoryState as Shipped } from '../../src/state.ts';

export { default, MemoryUiApi, Ops } from '../../src/index.ts';

export class MemoryState extends Shipped {
  private async wake(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** One more daily backup is owed now. */
  async startBackup(): Promise<void> {
    new ScheduledJob(JOBS['memory-backup'], this.ctx.storage.kv).owe(Date.now());
    await this.wake();
  }

  /** What was confirmed, tidied and read is `days` days older. */
  pass(days: number): void {
    const { sql } = this.ctx.storage;
    sql.exec(`UPDATE memories SET confirmed_at = confirmed_at - ?`, days * 86_400_000);
    sql.exec(`UPDATE uses SET day = date(day, ?)`, `-${String(days)} days`);
    sql.exec(`UPDATE meta SET value = date(value, ?) WHERE key = 'tidied_week'`, `-${String(days)} days`);
  }

  /** The object is a new account's: its tables are there and empty, and no job has a state. */
  async loseEverything(): Promise<void> {
    const { kv, sql } = this.ctx.storage;
    for (const [key] of [...kv.list()]) kv.delete(key);
    for (const table of ['memories', 'revisions', 'uses']) sql.exec(`DELETE FROM ${table}`);
    sql.exec(`DELETE FROM meta WHERE key != 'schema_version'`);
    await this.wake();
  }
}

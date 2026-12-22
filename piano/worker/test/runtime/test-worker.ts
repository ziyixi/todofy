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

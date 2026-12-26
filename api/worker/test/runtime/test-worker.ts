/** The Worker as it ships; its object lets the tests turn its clock, run the backup now and lose its data. */
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from '../../src/jobs.ts';
import { ApiState as Shipped } from '../../src/state.ts';

export { default, Ops } from '../../src/index.ts';

export class ApiState extends Shipped {
  private async wake(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Two admission boundaries on the real store: during restore and after a failed answer reservation. */
  probeAdmission(): { duringRestore: unknown; failed: boolean } {
    const { store, backup } = this['api'];
    const program = store.programs()[0];
    if (!program) throw new Error('missing program');
    const { id, digest } = program;
    const call = {
      caller: { id, digest },
      method: 'watch/watch.ui.v1.WatchUiService.CreateWatch',
      numbered: { key: 'number-1', fingerprint: 'synthetic' },
    };
    const settling = backup.settling.bind(backup);
    const reserve = store.expectAnswer.bind(store);
    const failure = new Error('synthetic reservation failure');
    try {
      backup.settling = () => true;
      const duringRestore = this.admit(call);
      backup.settling = settling;
      store.expectAnswer = () => {
        throw failure;
      };
      try {
        this.admit(call);
      } catch (error) {
        if (error !== failure) throw error;
        return { duringRestore, failed: true };
      }
      return { duringRestore, failed: false };
    } finally {
      backup.settling = settling;
      store.expectAnswer = reserve;
    }
  }

  /** One more daily backup is owed now. */
  async startBackup(): Promise<void> {
    new ScheduledJob(JOBS['api-backup'], this.ctx.storage.kv).owe(Date.now());
    await this.wake();
  }

  /** What programs did is `hours` hours older. */
  async pass(hours: number): Promise<void> {
    for (const table of ['calls', 'answers']) {
      this.ctx.storage.sql.exec(`UPDATE ${table} SET at = at - ?`, hours * 3_600_000);
    }
    await this.wake();
  }

  /** So many calls came since: the next one's number is that much higher. */
  async busy(calls: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO calls SELECT id + ?, program, method, at, status, refusal, duration_ms, replayed
        FROM calls ORDER BY id DESC LIMIT 1`,
      calls,
    );
    await this.wake();
  }

  /** How many rows each table holds. */
  rows(): Record<string, number> {
    const of = (table: string) =>
      this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
    return { programs: of('programs'), calls: of('calls'), answers: of('answers') };
  }

  /** The object is a new account's: its tables are there and empty, and no job has a state. */
  async loseEverything(): Promise<void> {
    const { kv, sql } = this.ctx.storage;
    for (const [key] of [...kv.list()]) kv.delete(key);
    for (const table of ['programs', 'calls', 'answers']) sql.exec(`DELETE FROM ${table}`);
    sql.exec(`DELETE FROM meta WHERE key != 'schema_version'`);
    await this.wake();
  }
}

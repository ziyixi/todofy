/**
 * The Worker as it ships, its object with two more calls for the backup's tests: `startBackup` brings the daily job
 * forward, and `loseEverything` leaves the object as a new account's would be, empty and without a job's state.
 */
import { BACKUP_KEY } from '@ziyixi/backup-kit';
import { MoneyState as ShippedState } from '../../src/state.ts';

export { LedgerFeed } from '../../src/service.ts';
export { Ops } from '../../src/ops.ts';
export { default } from '../../src/index.ts';

export class MoneyState extends ShippedState {
  async startBackup(): Promise<void> {
    this.ctx.storage.kv.delete(BACKUP_KEY);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async loseEverything(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    for (const [key] of this.ctx.storage.kv.list()) this.ctx.storage.kv.delete(key);
    for (const table of ['transactions', 'net_worth', 'requests']) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    this.ctx.storage.sql.exec(`DELETE FROM meta WHERE key != 'schema_version'`);
  }
}

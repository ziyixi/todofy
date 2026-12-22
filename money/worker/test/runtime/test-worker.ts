/**
 * The Worker as it ships, its object with three more calls for the tests: `startBackup` brings the daily job forward,
 * `loseEverything` leaves the object as a new account's would be, empty and without a job's state, and `upgradeFromFirst`
 * takes the tables back to the first version and upgrades them as the first start of this release does.
 */
import { BACKUP_KEY } from '@ziyixi/backup-kit';
import { MoneyState as ShippedState } from '../../src/state.ts';
import { Store } from '../../src/store.ts';

export { default, LedgerFeed, Ops } from '../../src/index.ts';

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

  upgradeFromFirst(): void {
    this.ctx.storage.sql.exec(`ALTER TABLE transactions DROP COLUMN account_ending`);
    this.ctx.storage.sql.exec(`UPDATE meta SET value = '1' WHERE key = 'schema_version'`);
    new Store(this.ctx.storage.sql).migrate();
  }
}

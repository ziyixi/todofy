/**
 * The Worker as it ships, its object with four more calls for the tests: `startBackup` owes one more daily backup now,
 * `loseEverything` makes the object a new account's, empty, without a job's state and just woken, `upgradeFromFirst`
 * takes the tables and a refusal back to the first version and upgrades them as this release's first start does, and
 * `restartAsleep` starts the object anew as a release does whose job is new to it, its former Alarm a day away.
 */
import { jobKey, ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from '../../src/jobs.ts';
import { MoneyState as ShippedState } from '../../src/state.ts';
import { Store } from '../../src/store.ts';

export { default, LedgerFeed, Ops } from '../../src/index.ts';

export class MoneyState extends ShippedState {
  async startBackup(): Promise<void> {
    new ScheduledJob(JOBS['money-backup'], this.ctx.storage.kv).owe(Date.now());
    await this.ctx.storage.setAlarm(Date.now());
  }

  async loseEverything(): Promise<void> {
    for (const [key] of this.ctx.storage.kv.list()) this.ctx.storage.kv.delete(key);
    for (const table of [
      'transactions',
      'net_worth',
      'account_balances',
      'account_holdings',
      'balance_import_sessions',
      'balance_import_staging',
      'requests',
    ])
      this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    this.ctx.storage.sql.exec(`DELETE FROM meta WHERE key != 'schema_version'`);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async restartAsleep(): Promise<void> {
    this.ctx.storage.kv.delete(jobKey(JOBS['money-backup']));
    await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
    await this.ctx.storage.sync();
    this.ctx.abort('restarted by the test');
  }

  upgradeFromFirst(): void {
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS account_holdings`);
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS balance_import_staging`);
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS balance_import_sessions`);
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS account_balances`);
    this.ctx.storage.sql.exec(`ALTER TABLE transactions DROP COLUMN account_ending`);
    this.ctx.storage.sql.exec(`UPDATE meta SET value = '1' WHERE key = 'schema_version'`);
    this.ctx.storage.sql.exec(`UPDATE meta SET value = json_remove(json_extract(value, '$[0]'), '$.kind')
      WHERE key = 'refusal'`);
    new Store(this.ctx.storage.sql).migrate();
  }

  /** Simulates a schema v3 store (3-column PK on account_balances) upgrading live to schema v5. */
  upgradeFromV3(): void {
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS account_holdings`);
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS balance_import_staging`);
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS balance_import_sessions`);
    this.ctx.storage.sql.exec(`CREATE TABLE account_balances_v3 (
      day TEXT NOT NULL,
      account TEXT NOT NULL,
      account_ending TEXT NOT NULL,
      kind INTEGER NOT NULL,
      balance_cents INTEGER NOT NULL,
      PRIMARY KEY (day, account, account_ending)
    ) WITHOUT ROWID`);
    this.ctx.storage.sql.exec(`INSERT INTO account_balances_v3 (day, account, account_ending, kind, balance_cents)
      SELECT day, account, account_ending, kind, balance_cents FROM account_balances`);
    this.ctx.storage.sql.exec(`DROP TABLE account_balances`);
    this.ctx.storage.sql.exec(`ALTER TABLE account_balances_v3 RENAME TO account_balances`);
    this.ctx.storage.sql.exec(`UPDATE meta SET value = '3' WHERE key = 'schema_version'`);
    new Store(this.ctx.storage.sql).migrate();
  }

  /** Simulates a schema v4 store (without account_holdings) upgrading live to schema v5. */
  upgradeFromV4(): void {
    this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS account_holdings`);
    this.ctx.storage.sql.exec(`UPDATE meta SET value = '4' WHERE key = 'schema_version'`);
    new Store(this.ctx.storage.sql).migrate();
  }
}

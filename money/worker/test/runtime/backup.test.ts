/**
 * The backup end to end in workerd, over a real bucket and a fake of Storage's BackupObjects: the Alarm writes it and
 * copies it, a store that lost everything takes it back, and until it has, nothing else is answered. Invented rows.
 */
import { randomUUID } from 'node:crypto';
import { ErrorCode } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reasonOf, rejection, startHarness, type Harness } from './harness.ts';

const DAY = 86_400_000;
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);

let h: Harness;
beforeEach(async () => {
  h = await startHarness({ backups: true });
});
afterEach(async () => {
  await h.dispose();
});

const status = () => h.backupApi.getBackupStatus({ name: 'backupStatus' });
const signals = async () => ((await h.opsStatus()).signals as { code: string }[]).map(({ code }) => code);

async function until(what: string, done: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function handOver(): Promise<void> {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    key: `row-${String(index)}`,
    day: index % 2 === 0 ? yesterday : today,
    merchant: 'Example Grocer',
    amount_cents: 100 + index,
    kind: 'spending' as const,
    category: 'Groceries',
    parent_category: 'Food',
    account: 'Example Checking',
  }));
  await h.replace({
    start_day: yesterday,
    end_day: today,
    transactions: rows,
    totals: {
      transaction_count: 40,
      income_cents: 0,
      spending_cents: rows.reduce((sum, row) => sum + row.amount_cents, 0),
    },
  });
  await h.replaceNetWorth({
    start_day: yesterday,
    end_day: today,
    net_worth_days: [{ day: yesterday, assets_cents: 5000, debts_cents: 700 }],
  });
}

const everything = async () => ({
  ledger: await h.api.getLedger({ name: 'ledger' }),
  transactions: (await h.api.searchTransactions({ startDay: yesterday, endDay: today })).transactions,
  worth: (await h.api.queryNetWorth({ name: 'ledger', startDay: yesterday, endDay: today })).netWorthDays,
});

const restore = (backup = '') => h.backupApi.restoreBackup({ name: 'backupStatus', backup });

it('keeps its rows when a store of the first version is upgraded', async () => {
  await handOver();
  const before = await everything();
  await h.upgradeFromFirst();
  expect(await everything()).toEqual(before);
});

it('shows a refusal that an earlier release stored until the ledger is accepted', async () => {
  const refusal = async () => (await h.api.getLedger({ name: 'ledger' })).refusal?.code;
  await rejection(h.replace({}));
  await h.upgradeFromFirst();
  expect(await refusal()).toBe(ErrorCode.INVALID_INPUT);
  await handOver();
  expect(await refusal()).toBeUndefined();
});

it('looks at a job the release brought at once, whenever the former code wanted to wake', async () => {
  const looked = async () => {
    const jobs = (await h.opsStatus()).jobs as { recent_runs?: unknown[] }[];
    return (jobs[0]?.recent_runs ?? []).length > 0;
  };
  await until('the first look of a new object', looked);
  await h.restartAsleep();
  await until('a look after the restart', looked);
}, 90_000);

describe('the backup', () => {
  it('is written, copied and restored into an empty store', async () => {
    await handOver();
    const before = await everything();
    await h.startBackup();
    await until('the copy', async () => (await status()).secondCopy?.copyTime !== undefined);

    const { lastBackup } = await status();
    const copied = (await h.copies()).objects.map(({ key }) => key);
    expect(copied).toContain(`${lastBackup}manifest.json`);
    expect(copied.some((key) => key.includes('/tables/transactions/'))).toBe(true);
    expect(copied.some((key) => key.includes('/tables/requests/'))).toBe(false);
    expect((await h.copies()).calls.map(({ props }) => props)).toContainEqual({
      app: 'money',
      namespace: 'money-copies',
    });
    // The dev bypass is on, which a deployment must not have; the backup itself reports nothing.
    expect(await signals()).toEqual(['access_not_configured']);
    expect((await h.opsStatus()).last_backup_at).toBeTypeOf('string');

    expect(reasonOf(await rejection(restore()))).toBe('STORE_NOT_EMPTY');
    await h.loseEverything();
    expect((await everything()).transactions).toEqual([]);
    await restore();
    await until('the restore', async () => (await status()).restore?.endTime !== undefined);
    expect(await everything()).toEqual(before);
    expect(JSON.stringify(h.logs)).not.toMatch(/Example|Groceries/);
  }, 90_000);

  it('answers nothing else while a restore is unfinished', async () => {
    await handOver();
    await h.startBackup();
    await until('the backup', async () => (await status()).lastBackup !== '');
    const { lastBackup } = await status();
    await h.loseEverything();
    await h.dropPart(lastBackup);
    await restore(lastBackup);

    expect(await rejection(handOver())).toMatchObject({ message: 'replace: unavailable' });
    expect(reasonOf(await rejection(h.api.getLedger({ name: 'ledger' })))).toBe('RESTORE_RUNNING');
    expect(
      reasonOf(
        await rejection(
          h.api.importLedger({
            name: 'ledger',
            startDay: today,
            endDay: today,
            transactions: [],
            requestId: randomUUID(),
          }),
        ),
      ),
    ).toBe('RESTORE_RUNNING');
    expect(await signals()).toContain('maintenance_mode');
    expect((await status()).restore).toMatchObject({ backup: lastBackup });
  }, 90_000);

  it('knows no backup before the first', async () => {
    expect(reasonOf(await rejection(restore()))).toBe('BACKUP_NOT_FOUND');
    expect(reasonOf(await rejection(restore('elsewhere/')))).toBe('BAD_REQUEST');
  });
});

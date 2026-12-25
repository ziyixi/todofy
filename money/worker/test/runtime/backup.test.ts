/**
 * The backup end to end in workerd, over a real bucket and a fake of Storage's BackupObjects: the Alarm writes it and
 * copies it, a store that lost everything takes it back by itself, from the bucket or, on a new account, from the copy,
 * and until it has, nothing else is answered. Invented rows.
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
  await h.replaceAccountBalances({
    start_day: yesterday,
    end_day: today,
    balances: [
      { day: yesterday, account: 'Example Checking', account_ending: '0011', kind: 'checking', balance_cents: 4300 },
      {
        day: today,
        account: 'Example Retirement',
        account_ending: '0099',
        kind: 'retirement_401k',
        balance_cents: 90000,
      },
    ],
  });
  await h.replaceAccountHoldings({
    start_day: yesterday,
    end_day: today,
    holdings: [
      {
        day: today,
        account: 'Example Retirement',
        account_ending: '0099',
        security: 'EXIDX',
        quantity_micros: '4500000',
        price_micros: '200000000',
      },
    ],
  });
}

const everything = async () => ({
  ledger: await h.api.getLedger({ name: 'ledger' }),
  transactions: (await h.api.searchTransactions({ startDay: yesterday, endDay: today })).transactions,
  worth: (await h.api.queryNetWorth({ name: 'ledger', startDay: yesterday, endDay: today })).netWorthDays,
  balances: (await h.api.queryAccountBalances({ name: 'ledger', startDay: yesterday, endDay: today })).balances,
  holdings: (await h.api.queryAccountHoldings({ name: 'ledger', startDay: yesterday, endDay: today })).holdings,
});

const restore = (backup = '') => h.backupApi.restoreBackup({ name: 'backupStatus', backup });

it('keeps its rows when a store of the first version is upgraded', async () => {
  await handOver();
  const { balances: _dropped, holdings: _droppedHoldings, ...before } = await everything();
  await h.upgradeFromFirst();
  expect(await everything()).toEqual({ ...before, balances: [], holdings: [] });
});

it('migrates schema v3 account_balances to v5 preserving rows and allowing same-name+mask different kinds', async () => {
  await handOver();
  const { holdings: _droppedHoldings, ...before } = await everything();
  await h.upgradeFromV3();
  expect(await everything()).toEqual({ ...before, holdings: [] });
  // Schema v4/v5 PK includes kind: same (day, account, account_ending) with another kind succeeds cleanly.
  const result = await h.replaceAccountBalances({
    start_day: yesterday,
    end_day: today,
    balances: [
      { day: yesterday, account: 'Example Checking', account_ending: '0011', kind: 'checking', balance_cents: 4300 },
      { day: yesterday, account: 'Example Checking', account_ending: '0011', kind: 'loan', balance_cents: 9500 },
    ],
  });
  expect(result).toEqual({ balance_count: 2, changed_count: 0 });
});

it('migrates schema v4 to v5 preserving balances and adding account_holdings', async () => {
  await handOver();
  const { holdings: _droppedHoldings, ...before } = await everything();
  await h.upgradeFromV4();
  expect(await everything()).toEqual({ ...before, holdings: [] });
  expect(
    await h.replaceAccountHoldings({
      start_day: today,
      end_day: today,
      holdings: [
        {
          day: today,
          account: 'Example Retirement',
          account_ending: '0099',
          security: 'EXIDX',
          quantity_micros: '4500000',
          price_micros: '200000000',
        },
      ],
    }),
  ).toEqual({ holding_count: 1, changed_count: 0 });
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

/** A ledger that is backed up and copied; what it answered. */
async function backedUp(): Promise<Awaited<ReturnType<typeof everything>>> {
  await handOver();
  const before = await everything();
  await h.startBackup();
  await until('the copy', async () => (await status()).secondCopy?.copyTime !== undefined);
  return before;
}

const comesBack = async (before: Awaited<ReturnType<typeof everything>>) => {
  await until('the restore', async () => (await status()).restore?.endTime !== undefined);
  expect(await everything()).toEqual(before);
};

describe('the backup', () => {
  it('is written, copied and restored by an empty store, excluding staging tables', async () => {
    await h.api.stageBalanceImport({
      name: 'ledger',
      sessionId: randomUUID(),
      startDay: yesterday,
      endDay: today,
      rowOffset: 0,
      balances: [{ day: today, account: 'Example Staged', accountEnding: '0077', kind: 1, balanceCents: 12_300 }],
    });
    const before = await backedUp();
    const { lastBackup } = await status();
    const copied = (await h.copies()).objects.map(({ key }) => key);
    expect(copied).toContain(`${lastBackup}manifest.json`);
    expect(copied.some((key) => key.includes('/tables/transactions/'))).toBe(true);
    expect(copied.some((key) => key.includes('/tables/account_balances/'))).toBe(true);
    expect(copied.some((key) => key.includes('/tables/account_holdings/'))).toBe(true);
    expect(copied.some((key) => key.includes('/tables/requests/'))).toBe(false);
    expect(copied.some((key) => key.includes('/tables/balance_import_sessions/'))).toBe(false);
    expect(copied.some((key) => key.includes('/tables/balance_import_staging/'))).toBe(false);
    expect((await h.copies()).calls.map(({ props }) => props)).toContainEqual({
      app: 'money',
      namespace: 'money-copies',
    });
    // The dev bypass is on, which a deployment must not have; the backup itself reports nothing.
    expect(await signals()).toEqual(['access_not_configured']);
    expect((await h.opsStatus()).last_backup_at).toBeTypeOf('string');

    expect(reasonOf(await rejection(restore(lastBackup)))).toBe('STORE_NOT_EMPTY');
    await h.loseEverything();
    await comesBack(before);
    expect(JSON.stringify(h.logs)).not.toMatch(/Example|Groceries/);
  }, 90_000);

  it('restores a schema v3 backup into a v5 store without losing account_balances', async () => {
    const { holdings: _dropped, ...before } = await backedUp();
    const { lastBackup } = await status();
    await h.downgradeManifestToV3(lastBackup);
    await h.loseEverything();
    await comesBack({ ...before, holdings: [] });
  }, 90_000);

  it('restores a schema v4 backup (without account_holdings) cleanly into a v5 store', async () => {
    const { holdings: _dropped, ...before } = await backedUp();
    const { lastBackup } = await status();
    await h.downgradeManifestToV4(lastBackup);
    await h.loseEverything();
    await comesBack({ ...before, holdings: [] });
  }, 90_000);

  it('comes back from the second copy on a new account', async () => {
    const before = await backedUp();
    await h.emptyBucket();
    await h.loseEverything();
    await comesBack(before);
  }, 90_000);

  it('answers nothing else while a restore is unfinished', async () => {
    await handOver();
    await h.startBackup();
    await until('the backup', async () => (await status()).lastBackup !== '');
    const { lastBackup } = await status();
    await h.dropPart(lastBackup);
    await h.loseEverything();
    await until('the restore', async () => (await status()).restore?.backup === lastBackup);

    expect(await rejection(handOver())).toMatchObject({ message: 'replace: unavailable' });
    expect(reasonOf(await rejection(h.api.getLedger({ name: 'ledger' })))).toBe('RESTORE_RUNNING');
    const given = { name: 'ledger', startDay: today, endDay: today, transactions: [], requestId: randomUUID() };
    expect(reasonOf(await rejection(h.api.importLedger(given)))).toBe('RESTORE_RUNNING');
    expect(await signals()).toContain('maintenance_mode');
  }, 90_000);

  it('knows no backup before the first', async () => {
    expect(reasonOf(await rejection(restore()))).toBe('BACKUP_NOT_FOUND');
    expect(reasonOf(await rejection(restore('elsewhere/')))).toBe('BAD_REQUEST');
  });
});

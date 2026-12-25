/**
 * The ledger end to end in workerd: the hand-over over its service binding, the owner's reads and import over HTTP, and
 * what Home sees. Every merchant, account and amount is invented.
 */
import { randomUUID } from 'node:crypto';
import type * as feed from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { AccountKind, ErrorCode, LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reasonOf, rejection, startHarness, type Harness } from './harness.ts';

const DAY = 86_400_000;
const TODAY = Date.now();
/** The UTC day `count` days ago. */
const ago = (count: number) => new Date(TODAY - count * DAY).toISOString().slice(0, 10);

const spend = (key: string, day: string, cents: number, change: Partial<feed.LedgerTransaction> = {}) =>
  ({
    key,
    day,
    merchant: 'Example Grocer',
    amount_cents: cents,
    kind: 'spending',
    category: 'Groceries',
    parent_category: 'Food',
    account: 'Example Checking',
    ...change,
  }) satisfies feed.LedgerTransaction;

/** A call whose totals agree with its rows. */
function days(start: string, end: string, transactions: feed.LedgerTransaction[]): feed.ReplaceLedgerDaysRequest {
  const sum = (kind: feed.LedgerTransaction_Kind) =>
    transactions.filter((row) => row.kind === kind).reduce((total, row) => total + row.amount_cents, 0);
  return {
    start_day: start,
    end_day: end,
    transactions,
    totals: {
      transaction_count: transactions.length,
      income_cents: 0 - sum('income'),
      spending_cents: sum('spending'),
    },
  };
}

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.dispose();
});

const all = async () =>
  (await h.api.searchTransactions({ startDay: '2020-01-01', endDay: ago(0) })).transactions.map((row) => [
    row.day,
    row.amountCents,
  ]);

describe('the hand-over', () => {
  it('replaces its days as a whole, however often they are sent', async () => {
    const first = days(ago(9), ago(0), [
      spend('a', ago(9), 1000),
      spend('b', ago(1), 2000, { pending: true }),
      spend('pay', ago(5), -300_000, { kind: 'income', category: 'Paycheck', parent_category: '' }),
      spend('move', ago(5), 50_000, { kind: 'transfer', category: '', parent_category: '' }),
    ]);
    expect(await h.replace(first)).toEqual({ transaction_count: 4, missing_range: null });
    expect(await h.replace(first)).toEqual({ transaction_count: 4, missing_range: null });
    expect(await all()).toEqual([
      [ago(9), 1000],
      [ago(5), 50_000],
      [ago(5), -300_000],
      [ago(1), 2000],
    ]);
    // The bank settled one under another identifier and amount: nothing of the old one stays.
    await h.replace(days(ago(3), ago(0), [spend('b-settled', ago(1), 2150)]));
    expect((await all()).at(-1)).toEqual([ago(1), 2150]);
    expect((await h.api.getLedger({ name: 'ledger' })).transactionCount).toBe(4);
  });

  it('moves a transaction the bank dated anew from a day outside the range', async () => {
    await h.replace(days(ago(20), ago(11), [spend('a', ago(11), 1000)]));
    await h.replace(days(ago(10), ago(0), [spend('a', ago(10), 1000)]));
    expect(await all()).toEqual([[ago(10), 1000]]);
  });

  it('tells which days are missing, newest first', async () => {
    await h.replace(days(ago(40), ago(38), []));
    await h.replace(days(ago(30), ago(28), []));
    expect(await h.replace(days(ago(9), ago(0), []))).toEqual({
      transaction_count: 0,
      missing_range: { start_day: ago(27), end_day: ago(10) },
    });
    expect((await h.api.getLedger({ name: 'ledger' })).missingRanges).toMatchObject([
      { startDay: ago(37), endDay: ago(31) },
      { startDay: ago(27), endDay: ago(10) },
    ]);
    expect((await h.replace(days(ago(27), ago(10), []))).missing_range).toEqual({
      start_day: ago(37),
      end_day: ago(31),
    });
  });

  it('refuses a call that does not add up, keeps what it had and tells the owner why', async () => {
    const good = days(ago(9), ago(0), [spend('a', ago(2), 1000), spend('b', ago(1), 2000)]);
    await h.replace(good);
    const totals = good.totals;
    const refused: [unknown, string][] = [
      [{ ...good, totals: { ...totals, transaction_count: 3 } }, 'count_differs'],
      [{ ...good, totals: { ...totals, income_cents: 1 } }, 'income_differs'],
      [{ ...good, totals: { ...totals, spending_cents: 3001 } }, 'spending_differs'],
      [days(ago(9), ago(0), [spend('a', ago(2), 1), spend('a', ago(1), 1)]), 'duplicate_key'],
      [days(ago(9), ago(0), [spend('a', ago(12), 1)]), 'day_outside_range'],
      [days(ago(0), ago(9), []), 'invalid_input'],
      [days(ago(93), ago(0), []), 'invalid_input'],
      [{ ...good, account_number: 'x' }, 'invalid_input'],
      [{}, 'invalid_input'],
    ];
    for (const [input, code] of refused) {
      expect(await rejection(h.replace(input)), code).toMatchObject({ message: `replace: ${code}` });
      const ledger = await h.api.getLedger({ name: 'ledger' });
      expect(ledger.refusal?.code, code).toBe(ErrorCode[code.toUpperCase() as keyof typeof ErrorCode]);
    }
    expect(await all()).toEqual([
      [ago(2), 1000],
      [ago(1), 2000],
    ]);
    await h.replace(good);
    expect((await h.api.getLedger({ name: 'ledger' })).refusal).toBeUndefined();
  });

  it('refuses a read that lost most of the days it held', async () => {
    const rows = Array.from({ length: 20 }, (_, index) => spend(`k${String(index)}`, ago(1), 100));
    await h.replace(days(ago(9), ago(0), rows));
    expect(await rejection(h.replace(days(ago(9), ago(0), rows.slice(0, 9))))).toMatchObject({
      message: 'replace: too_few',
    });
    expect((await h.replace(days(ago(9), ago(0), rows.slice(0, 10)))).transaction_count).toBe(10);
  });

  it('takes the largest call, and nothing from a source it does not know', async () => {
    const rows = Array.from({ length: 500 }, (_, index) => spend(`k${String(index)}`, ago(index % 90), index));
    expect((await h.replace(days(ago(92), ago(0), rows))).transaction_count).toBe(500);
    expect(await rejection(h.replace(days(ago(9), ago(0), []), true))).toMatchObject({
      message: 'other: invalid_input',
    });
    expect((await h.api.getLedger({ name: 'ledger' })).refusal).toBeUndefined();
  });
});

it('tells accounts of one name apart by their last digits, given apart or in the name', async () => {
  const twice = [
    spend('a', ago(2), 100, { account_ending: '0011' }),
    spend('b', ago(1), 200, { account: 'Example Checking (0022)' }),
  ];
  await h.replace(days(ago(2), ago(1), twice));
  const { transactions } = await h.api.searchTransactions({ startDay: ago(2), endDay: ago(1) });
  expect(transactions.map((row) => [row.account, row.accountEnding])).toEqual([
    ['Example Checking', '0011'],
    ['Example Checking', '0022'],
  ]);
});

describe('the net worth', () => {
  const worth = (day: string, assets: number, debts: number) => ({ day, assets_cents: assets, debts_cents: debts });
  const read = async () =>
    (await h.api.queryNetWorth({ name: 'ledger', startDay: ago(3660), endDay: ago(0) })).netWorthDays.map((row) => [
      row.day,
      row.assetsCents,
      row.debtsCents,
    ]);

  it('is replaced by range too, from some of its days', async () => {
    const months = [worth(ago(60), 900_000, 5_000), worth(ago(90), 800_000, 0)];
    expect(await h.replaceNetWorth({ start_day: ago(3660), end_day: ago(31), net_worth_days: months })).toEqual({
      day_count: 2,
      changed_day_count: 0,
    });
    const days = { start_day: ago(30), end_day: ago(0), net_worth_days: [worth(ago(1), 1_000_000, 4_000)] };
    await h.replaceNetWorth(days);
    // Only a day that was held with other values counts as changed: neither a new one nor the same again.
    expect((await h.replaceNetWorth(days)).changed_day_count).toBe(0);
    const later = [worth(ago(1), 1_000_100, 4_000), worth(ago(0), -5, 0)];
    expect(await h.replaceNetWorth({ ...days, net_worth_days: later })).toEqual({ day_count: 2, changed_day_count: 1 });
    expect(await read()).toEqual([
      [ago(90), 800_000, 0],
      [ago(60), 900_000, 5_000],
      [ago(1), 1_000_100, 4_000],
      [ago(0), -5, 0],
    ]);
  });

  it('is refused whole when a day is outside, twice there, empty or owed less than nothing', async () => {
    const days = (...rows: object[]) => ({ start_day: ago(9), end_day: ago(0), net_worth_days: rows });
    const refused: [object, string][] = [
      [days(worth(ago(10), 1, 0)), 'day_outside_range'],
      [days(worth(ago(1), 1, 0), worth(ago(1), 2, 0)), 'duplicate_key'],
      [days(), 'invalid_input'],
      [days(worth(ago(1), 1, -1)), 'invalid_input'],
      [days({ day: ago(1), assets_cents: null, debts_cents: 0 }), 'invalid_input'],
    ];
    for (const [input, code] of refused)
      expect(await rejection(h.replaceNetWorth(input)), code).toMatchObject({ message: `worth: ${code}` });
    expect(await read()).toEqual([]);
    const tooLong = h.api.queryNetWorth({ name: 'ledger', startDay: ago(3661), endDay: ago(0) });
    expect(reasonOf(await rejection(tooLong))).toBe('BAD_REQUEST');
  });
});

describe('the account balances', () => {
  const balance = (
    day: string,
    account: string,
    kind: feed.AccountKind,
    cents: number,
    account_ending = '',
  ): feed.AccountBalanceDay => ({
    day,
    account,
    account_ending,
    kind,
    balance_cents: cents,
  });
  const read = async () =>
    (await h.api.queryAccountBalances({ name: 'ledger', startDay: ago(3660), endDay: ago(0) })).balances.map((row) => [
      row.day,
      row.account,
      row.accountEnding,
      row.kind,
      row.balanceCents,
    ]);

  it('is replaced by range with missing days omitted, splits endings and counts changes', async () => {
    const first = {
      start_day: ago(14),
      end_day: ago(0),
      balances: [
        balance(ago(10), 'Example Brokerage (0042)', 'investment', 250_000),
        balance(ago(10), 'Example Retirement', 'retirement_401k', 900_000, '0099'),
        balance(ago(2), 'Example Brokerage', 'investment', 260_000, '0042'),
      ],
    };
    expect(await h.replaceAccountBalances(first)).toEqual({ balance_count: 3, changed_count: 0 });
    expect(await h.replaceAccountBalances(first)).toEqual({ balance_count: 3, changed_count: 0 });
    const updated = {
      ...first,
      balances: [
        balance(ago(10), 'Example Brokerage', 'investment', 255_000, '0042'),
        balance(ago(10), 'Example Retirement', 'retirement_401k', 900_000, '0099'),
        balance(ago(0), 'Example Stock Plan', 'stock_plan', 1_200_000),
      ],
    };
    expect(await h.replaceAccountBalances(updated)).toEqual({ balance_count: 3, changed_count: 1 });
    expect(await read()).toEqual([
      [ago(10), 'Example Brokerage', '0042', AccountKind.INVESTMENT, 255_000],
      [ago(10), 'Example Retirement', '0099', AccountKind.RETIREMENT_401K, 900_000],
      [ago(0), 'Example Stock Plan', '', AccountKind.STOCK_PLAN, 1_200_000],
    ]);
  });

  it('accepts loan, empty account names, and same (day, account, ending) with different kinds', async () => {
    const call = {
      start_day: ago(5),
      end_day: ago(0),
      balances: [
        balance(ago(2), '', 'checking', 100_000, ''),
        balance(ago(2), 'Example Bank', 'checking', 200_000, '0011'),
        balance(ago(2), 'Example Bank', 'savings', 300_000, '0011'),
        balance(ago(2), 'Example Bank', 'loan', 1_500_000, '0011'),
        balance(ago(2), 'Example Bank', 'checking', 50_000, '0022'),
      ],
    };
    expect(await h.replaceAccountBalances(call)).toEqual({ balance_count: 5, changed_count: 0 });
    expect(await h.replaceAccountBalances(call)).toEqual({ balance_count: 5, changed_count: 0 });
    expect(await read()).toEqual([
      [ago(2), '', '', AccountKind.CHECKING, 100_000],
      [ago(2), 'Example Bank', '0011', AccountKind.CHECKING, 200_000],
      [ago(2), 'Example Bank', '0011', AccountKind.SAVINGS, 300_000],
      [ago(2), 'Example Bank', '0011', AccountKind.LOAN, 1_500_000],
      [ago(2), 'Example Bank', '0022', AccountKind.CHECKING, 50_000],
    ]);
  });

  it('refuses outside days, duplicates after normalization, empty calls and invalid ranges', async () => {
    const call = (...rows: object[]) => ({ start_day: ago(9), end_day: ago(0), balances: rows });
    const refused: [object, string][] = [
      [call(balance(ago(10), 'Example Brokerage', 'investment', 100)), 'day_outside_range'],
      [
        call(
          balance(ago(1), 'Example Brokerage (0042)', 'investment', 100),
          balance(ago(1), 'Example Brokerage', 'investment', 200, '0042'),
        ),
        'duplicate_key',
      ],
      [call(), 'invalid_input'],
      [call({ day: ago(1), account: 'Example', kind: 'unknown', balance_cents: 100 }), 'invalid_input'],
    ];
    for (const [input, code] of refused)
      expect(await rejection(h.replaceAccountBalances(input)), code).toMatchObject({ message: `balances: ${code}` });
    expect(await read()).toEqual([]);
    const tooLong = h.api.queryAccountBalances({ name: 'ledger', startDay: ago(3661), endDay: ago(0) });
    expect(reasonOf(await rejection(tooLong))).toBe('BAD_REQUEST');
  });
});

describe('staged daily account balance file import', () => {
  const queryAll = async (startDay: string, endDay: string, pageSize = 0) => {
    const out: {
      day: string;
      account: string;
      accountEnding: string;
      kind: AccountKind;
      balanceCents: number;
    }[] = [];
    let pageToken = '';
    let pages = 0;
    do {
      const page = await h.api.queryAccountBalances({ name: 'ledger', startDay, endDay, pageSize, pageToken });
      out.push(...page.balances);
      pageToken = page.nextPageToken;
      pages += 1;
    } while (pageToken !== '');
    return { rows: out, pages };
  };

  it('stages, previews exact diff & accounts without mutating live data, commits atomically, and is idempotent', async () => {
    // Seed existing transactions, net worth, and balances (both inside and outside import range).
    await h.replace(days(ago(20), ago(15), [spend('keep-tx', ago(18), 4_200)]));
    await h.replaceNetWorth({
      start_day: ago(20),
      end_day: ago(15),
      net_worth_days: [{ day: ago(18), assets_cents: 800_000, debts_cents: 20_000 }],
    });
    await h.replaceAccountBalances({
      start_day: ago(30),
      end_day: ago(0),
      balances: [
        { day: ago(25), account: 'Outside Account', account_ending: '0009', kind: 'checking', balance_cents: 50_000 },
        { day: ago(10), account: 'Example Checking', account_ending: '0001', kind: 'checking', balance_cents: 100_000 },
        { day: ago(10), account: 'Removed Account', account_ending: '0008', kind: 'savings', balance_cents: 75_000 },
      ],
    });

    const sessionId = randomUUID();
    const startDay = ago(15);
    const endDay = ago(0);
    // Includes: changed row, added rows, deleted row, missing days, empty account name, same name + diff mask & kind, loan.
    const stagedRows = [
      {
        day: ago(10),
        account: 'Example Checking',
        accountEnding: '0001',
        kind: AccountKind.CHECKING,
        balanceCents: 120_000,
      },
      {
        day: ago(10),
        account: 'Example Checking',
        accountEnding: '0002',
        kind: AccountKind.CHECKING,
        balanceCents: 30_000,
      },
      {
        day: ago(10),
        account: 'Example Checking',
        accountEnding: '0001',
        kind: AccountKind.LOAN,
        balanceCents: 2_500_000,
      },
      { day: ago(8), account: '', accountEnding: '', kind: AccountKind.SAVINGS, balanceCents: 45_000 },
      { day: ago(2), account: 'Example Card', accountEnding: '0004', kind: AccountKind.CREDIT, balanceCents: 88_000 },
    ];
    expect(
      await h.api.stageBalanceImport({
        name: 'ledger',
        sessionId,
        startDay,
        endDay,
        rowOffset: 0,
        balances: stagedRows,
        requestId: randomUUID(),
      }),
    ).toEqual({ $typeName: 'money.ui.v1.StageBalanceImportResponse', sessionId, stagedRowCount: 5 });

    // Before commit: live account_balances is completely untouched!
    expect((await queryAll(ago(30), ago(0))).rows.map((r) => [r.day, r.account, r.balanceCents])).toEqual([
      [ago(25), 'Outside Account', 50_000],
      [ago(10), 'Example Checking', 100_000],
      [ago(10), 'Removed Account', 75_000],
    ]);

    const preview = await h.api.previewBalanceImport({ name: 'ledger', sessionId });
    expect(preview).toMatchObject({
      sessionId,
      startDay,
      endDay,
      rowCount: 5,
      accountCount: 5,
      addedCount: 4,
      changedCount: 1,
      deletedCount: 1,
    });
    expect(preview.accounts).toEqual([
      expect.objectContaining({
        account: '',
        accountEnding: '',
        kind: AccountKind.SAVINGS,
        firstDay: ago(8),
        lastDay: ago(8),
        rowCount: 1,
      }),
      expect.objectContaining({
        account: 'Example Card',
        accountEnding: '0004',
        kind: AccountKind.CREDIT,
        rowCount: 1,
      }),
      expect.objectContaining({
        account: 'Example Checking',
        accountEnding: '0001',
        kind: AccountKind.CHECKING,
        rowCount: 1,
      }),
      expect.objectContaining({
        account: 'Example Checking',
        accountEnding: '0001',
        kind: AccountKind.LOAN,
        rowCount: 1,
      }),
      expect.objectContaining({
        account: 'Example Checking',
        accountEnding: '0002',
        kind: AccountKind.CHECKING,
        rowCount: 1,
      }),
    ]);

    const commitRequestId = randomUUID();
    const committed = await h.api.commitBalanceImport({
      name: 'ledger',
      sessionId,
      expectedRowCount: 5,
      requestId: commitRequestId,
    });
    expect(committed).toMatchObject({ startDay, endDay, rowCount: 5, addedCount: 4, changedCount: 1, deletedCount: 1 });
    // Repeating commit with the same requestId replays idempotently.
    expect(
      await h.api.commitBalanceImport({ name: 'ledger', sessionId, expectedRowCount: 5, requestId: commitRequestId }),
    ).toEqual(committed);

    // Outside-range balance, transactions, and net worth remain untouched.
    const live = (await queryAll(ago(30), ago(0))).rows;
    expect(live.map((r) => [r.day, r.account, r.accountEnding, r.kind, r.balanceCents])).toEqual([
      [ago(25), 'Outside Account', '0009', AccountKind.CHECKING, 50_000],
      [ago(10), 'Example Checking', '0001', AccountKind.CHECKING, 120_000],
      [ago(10), 'Example Checking', '0001', AccountKind.LOAN, 2_500_000],
      [ago(10), 'Example Checking', '0002', AccountKind.CHECKING, 30_000],
      [ago(8), '', '', AccountKind.SAVINGS, 45_000],
      [ago(2), 'Example Card', '0004', AccountKind.CREDIT, 88_000],
    ]);
    expect(await all()).toEqual([[ago(18), 4_200]]);
    expect(
      (await h.api.queryNetWorth({ name: 'ledger', startDay: ago(20), endDay: ago(15) })).netWorthDays,
    ).toHaveLength(1);

    // Re-importing exact same file is idempotent: 0 added, 0 changed, 0 deleted.
    const secondSession = randomUUID();
    await h.api.stageBalanceImport({
      name: 'ledger',
      sessionId: secondSession,
      startDay,
      endDay,
      rowOffset: 0,
      balances: stagedRows,
    });
    expect(await h.api.previewBalanceImport({ name: 'ledger', sessionId: secondSession })).toMatchObject({
      rowCount: 5,
      addedCount: 0,
      changedCount: 0,
      deletedCount: 0,
    });
    expect(
      await h.api.commitBalanceImport({ name: 'ledger', sessionId: secondSession, expectedRowCount: 5 }),
    ).toMatchObject({
      rowCount: 5,
      addedCount: 0,
      changedCount: 0,
      deletedCount: 0,
    });
  });

  it('rejects invalid or duplicate rows with exact 1-based row number and keeps live data unchanged on mid-staging failure', async () => {
    await h.replaceAccountBalances({
      start_day: ago(10),
      end_day: ago(0),
      balances: [
        { day: ago(3), account: 'Existing Account', account_ending: '0001', kind: 'checking', balance_cents: 99_900 },
      ],
    });

    const sessionId = randomUUID();
    const startDay = ago(10);
    const endDay = ago(0);
    // Chunk 0 stages 2 valid rows.
    await h.api.stageBalanceImport({
      name: 'ledger',
      sessionId,
      startDay,
      endDay,
      rowOffset: 0,
      balances: [
        {
          day: ago(4),
          account: 'Example Checking',
          accountEnding: '0001',
          kind: AccountKind.CHECKING,
          balanceCents: 10_000,
        },
        {
          day: ago(3),
          account: 'Example Checking',
          accountEnding: '0001',
          kind: AccountKind.CHECKING,
          balanceCents: 20_000,
        },
      ],
    });
    // Chunk 1 fails on row 4 (1-based: rowOffset 2 + index 1 + 1 = 4) due to duplicate across chunks.
    const dupErr = await rejection(
      h.api.stageBalanceImport({
        name: 'ledger',
        sessionId,
        startDay,
        endDay,
        rowOffset: 2,
        balances: [
          {
            day: ago(2),
            account: 'Example Checking',
            accountEnding: '0001',
            kind: AccountKind.CHECKING,
            balanceCents: 30_000,
          },
          {
            day: ago(4),
            account: 'Example Checking',
            accountEnding: '0001',
            kind: AccountKind.CHECKING,
            balanceCents: 99_000,
          },
        ],
      }),
    );
    expect(reasonOf(dupErr)).toBe('DUPLICATE_BALANCE_KEY');
    expect((dupErr as { status?: { metadata?: Record<string, string> } }).status?.metadata).toEqual({ row: '4' });

    // Chunk 1 with out-of-range date reports exact row number (row 3) without echoing private values.
    const outErr = await rejection(
      h.api.stageBalanceImport({
        name: 'ledger',
        sessionId,
        startDay,
        endDay,
        rowOffset: 2,
        balances: [
          {
            day: ago(11),
            account: 'SecretName',
            accountEnding: '0099',
            kind: AccountKind.CHECKING,
            balanceCents: 777_700,
          },
        ],
      }),
    );
    expect(reasonOf(outErr)).toBe('INVALID_BALANCE_ROW');
    expect((outErr as { status?: { metadata?: Record<string, string> } }).status?.metadata).toEqual({
      row: '3',
      problem: 'day_outside_range',
    });
    expect(JSON.stringify([outErr, h.logs])).not.toMatch(/SecretName|777_?700/);

    // Attempting to commit the incomplete session with the full expected count fails cleanly.
    expect(
      reasonOf(await rejection(h.api.commitBalanceImport({ name: 'ledger', sessionId, expectedRowCount: 4 }))),
    ).toBe('BAD_REQUEST');

    // Live balances remain 100% untouched after mid-staging failures and safe to re-run cleanly.
    expect((await queryAll(ago(10), ago(0))).rows.map((r) => [r.day, r.account, r.balanceCents])).toEqual([
      [ago(3), 'Existing Account', 99_900],
    ]);
  });

  it('stages >2,000 rows in multiple chunks, commits atomically, and paginates QueryAccountBalances cleanly', async () => {
    // 5,400 rows across 9 accounts × 600 days (~2 years), staged in 3 chunks of 1,800 rows.
    const startDay = ago(650);
    const endDay = ago(0);
    const accounts = Array.from({ length: 9 }, (_, idx) => ({
      account: `Example Account ${String(idx + 1)}`,
      accountEnding: String(1000 + idx),
      kind: idx === 8 ? AccountKind.LOAN : idx % 2 === 0 ? AccountKind.CHECKING : AccountKind.INVESTMENT,
    }));
    const rows = Array.from({ length: 600 }, (_, dayIdx) => {
      const day = ago(600 - dayIdx);
      return accounts.map((acct, acctIdx) => ({
        day,
        account: acct.account,
        accountEnding: acct.accountEnding,
        kind: acct.kind,
        balanceCents: (acctIdx + 1) * 100_000 + dayIdx * 10,
      }));
    }).flat();
    expect(rows).toHaveLength(5400);

    const sessionId = randomUUID();
    for (let offset = 0; offset < rows.length; offset += 1800) {
      const res = await h.api.stageBalanceImport({
        name: 'ledger',
        sessionId,
        startDay,
        endDay,
        rowOffset: offset,
        balances: rows.slice(offset, offset + 1800),
        requestId: randomUUID(),
      });
      expect(res.stagedRowCount).toBe(offset + 1800);
    }

    const preview = await h.api.previewBalanceImport({ name: 'ledger', sessionId });
    expect(preview).toMatchObject({
      rowCount: 5400,
      accountCount: 9,
      addedCount: 5400,
      changedCount: 0,
      deletedCount: 0,
    });
    expect(
      await h.api.commitBalanceImport({ name: 'ledger', sessionId, expectedRowCount: 5400, requestId: randomUUID() }),
    ).toMatchObject({ rowCount: 5400, addedCount: 5400, changedCount: 0, deletedCount: 0 });

    // Read all 5,400 rows back via default paginated QueryAccountBalances (pageSize 4000 -> 2 pages).
    const readBack = await queryAll(startDay, endDay);
    expect(readBack.pages).toBe(2);
    expect(readBack.rows).toHaveLength(5400);
    expect(readBack.rows.filter((r) => r.kind === AccountKind.LOAN)).toHaveLength(600);
    // Mismatched page_token range is refused.
    const firstPage = await h.api.queryAccountBalances({ name: 'ledger', startDay, endDay, pageSize: 100 });
    expect(firstPage.nextPageToken).not.toBe('');
    expect(
      reasonOf(
        await rejection(
          h.api.queryAccountBalances({
            name: 'ledger',
            startDay: ago(649),
            endDay,
            pageToken: firstPage.nextPageToken,
          }),
        ),
      ),
    ).toBe('BAD_REQUEST');
  }, 60_000);

  it('commits 50,000 staged rows atomically inside one Durable Object transaction', async () => {
    const startDay = ago(1000);
    const endDay = ago(0);
    const totalAccounts = 50;
    const totalDays = 1000;
    const totalRows = totalAccounts * totalDays; // 50,000 rows
    const sessionId = randomUUID();
    const chunkSize = 5000;
    let offset = 0;
    let batch: {
      day: string;
      account: string;
      accountEnding: string;
      kind: AccountKind;
      balanceCents: number;
    }[] = [];

    for (let dayIdx = 0; dayIdx < totalDays; dayIdx++) {
      const day = ago(totalDays - 1 - dayIdx);
      for (let acctIdx = 0; acctIdx < totalAccounts; acctIdx++) {
        batch.push({
          day,
          account: `Acct ${String(acctIdx + 1)}`,
          accountEnding: String(2000 + acctIdx),
          kind: acctIdx % 10 === 0 ? AccountKind.LOAN : AccountKind.CHECKING,
          balanceCents: 100_000 + dayIdx,
        });
        if (batch.length === chunkSize) {
          const staged = await h.api.stageBalanceImport({
            name: 'ledger',
            sessionId,
            startDay,
            endDay,
            rowOffset: offset,
            balances: batch,
          });
          offset += batch.length;
          expect(staged.stagedRowCount).toBe(offset);
          batch = [];
        }
      }
    }
    expect(offset).toBe(totalRows);

    const preview = await h.api.previewBalanceImport({ name: 'ledger', sessionId });
    expect(preview).toMatchObject({
      rowCount: totalRows,
      accountCount: totalAccounts,
      addedCount: totalRows,
      changedCount: 0,
      deletedCount: 0,
    });
    const commit = await h.api.commitBalanceImport({ name: 'ledger', sessionId, expectedRowCount: totalRows });
    expect(commit).toMatchObject({
      rowCount: totalRows,
      addedCount: totalRows,
      changedCount: 0,
      deletedCount: 0,
    });
    // Spot-check first and last page boundary cleanly.
    const page1 = await h.api.queryAccountBalances({ name: 'ledger', startDay, endDay, pageSize: 4000 });
    expect(page1.balances).toHaveLength(4000);
    expect(page1.nextPageToken).not.toBe('');
  }, 90_000);
});

describe('a refused hand-over', () => {
  const ledger = days(ago(9), ago(0), [spend('a', ago(1), 1000)]);
  const worth = {
    start_day: ago(9),
    end_day: ago(0),
    net_worth_days: [{ day: ago(1), assets_cents: 1, debts_cents: 0 }],
  };
  const refuseLedger = () => rejection(h.replace({ ...ledger, totals: { ...ledger.totals, transaction_count: 2 } }));
  const refuseWorth = () => rejection(h.replaceNetWorth({ ...worth, net_worth_days: [] }));
  const shown = async () => (await h.api.getLedger({ name: 'ledger' })).refusal?.code;

  it('is shown until the net worth is accepted, when it was the net worth', async () => {
    await refuseWorth();
    await h.replace(ledger);
    expect(await shown()).toBe(ErrorCode.INVALID_INPUT);
    await h.replaceNetWorth(worth);
    expect(await shown()).toBeUndefined();
  });

  it('is shown until the ledger is accepted, when it was the ledger', async () => {
    await refuseLedger();
    await h.replaceNetWorth(worth);
    expect(await shown()).toBe(ErrorCode.COUNT_DIFFERS);
    await h.replace(ledger);
    expect(await shown()).toBeUndefined();
  });

  it('is the newest one when both were refused, and then the one that remains', async () => {
    await refuseLedger();
    await refuseWorth();
    expect(await shown()).toBe(ErrorCode.INVALID_INPUT);
    await h.replaceNetWorth(worth);
    expect(await shown()).toBe(ErrorCode.COUNT_DIFFERS);
  });
});

describe("the owner's ledger", () => {
  it('is empty, then says how far it reaches and when it was last given', async () => {
    const empty = await h.api.getLedger({ name: 'ledger' });
    expect(empty).toMatchObject({ startDay: '', endDay: '', transactionCount: 0, stale: false, missingRanges: [] });
    expect(empty.feedTime).toBeUndefined();
    // Filled gaps alone say nothing about the daily hand-over.
    await h.replace(days(ago(30), ago(20), []));
    expect((await h.api.getLedger({ name: 'ledger' })).feedTime).toBeUndefined();
    await h.replace(days(ago(19), ago(1), [spend('a', ago(2), 1000)]));
    const ledger = await h.api.getLedger({ name: 'ledger' });
    expect(ledger).toMatchObject({ startDay: ago(30), endDay: ago(1), transactionCount: 1, stale: false });
    expect(Number(ledger.feedTime?.seconds)).toBeGreaterThan(TODAY / 1000 - 60);
  });

  it('says when its rows were last replaced, also for days long past and as many rows as before', async () => {
    const read = async () => {
      const { updateTime, transactionCount } = await h.api.getLedger({ name: 'ledger' });
      return [updateTime === undefined ? 0 : timestampMs(updateTime), transactionCount] as const;
    };
    expect(await read()).toEqual([0, 0]);
    const range = [ago(60), ago(50)] as const;
    await h.replace(days(...range, [spend('a', ago(55), 1000)]));
    const [first, count] = await read();
    expect(first).toBeGreaterThan(TODAY - 60_000);
    await h.replace(days(...range, [spend('a', ago(55), 2000)]));
    const [second, same] = await read();
    expect([second > first, same]).toEqual([true, count]);
    await h.api.importLedger({ name: 'ledger', startDay: ago(60), endDay: ago(50), transactions: [] });
    expect((await read())[0]).toBeGreaterThan(second);
  });

  it('pages through the days, oldest first', async () => {
    await h.replace(
      days(
        ago(9),
        ago(0),
        Array.from({ length: 7 }, (_, index) => spend(`k${String(index)}`, ago(index % 3), index + 1)),
      ),
    );
    const seen: number[] = [];
    let pageToken = '';
    do {
      const page = await h.api.searchTransactions({ startDay: ago(1), endDay: ago(0), pageSize: 2, pageToken });
      expect(page.transactions.length).toBeLessThanOrEqual(2);
      seen.push(...page.transactions.map((row) => row.amountCents));
      pageToken = page.nextPageToken;
    } while (pageToken !== '');
    expect(seen).toEqual([2, 5, 1, 4, 7]);
    const { nextPageToken } = await h.api.searchTransactions({ startDay: ago(9), endDay: ago(0), pageSize: 2 });
    const other = h.api.searchTransactions({ startDay: ago(8), endDay: ago(0), pageToken: nextPageToken });
    expect(reasonOf(await rejection(other))).toBe('BAD_REQUEST');
  });

  const row = (day: string, amountCents: number) => ({
    day,
    merchant: 'Example Cafe',
    amountCents,
    kind: Kind.SPENDING,
    category: 'Restaurants',
    parentCategory: '',
    account: 'Example Card',
    pending: false,
    excluded: false,
  });

  it('imports a range of an export file once per request ID', async () => {
    const input = {
      name: 'ledger',
      startDay: ago(400),
      endDay: ago(100),
      transactions: [row(ago(400), 450), row(ago(100), 450), row(ago(100), 450)],
      requestId: randomUUID(),
    };
    expect(await h.api.importLedger(input)).toMatchObject({
      startDay: ago(400),
      endDay: ago(100),
      transactionCount: 3,
    });
    await h.replace(days(ago(120), ago(90), [spend('a', ago(95), 1000)]));
    // The repeat changes nothing: the hand-over since then stays.
    expect((await h.api.importLedger(input)).transactionCount).toBe(3);
    expect(await all()).toEqual([
      [ago(400), 450],
      [ago(95), 1000],
    ]);
    const reused = h.api.importLedger({ ...input, startDay: ago(399), transactions: [] });
    expect(reasonOf(await rejection(reused))).toBe('BAD_REQUEST');
  });

  it('refuses an import outside its days, over its size or of a range that is none', async () => {
    const input = (change: object) =>
      h.api.importLedger({ name: 'ledger', startDay: ago(9), endDay: ago(0), transactions: [], ...change });
    const reasons: [object, string][] = [
      [{ transactions: [row(ago(10), 1)] }, 'DAY_OUTSIDE_RANGE'],
      [{ transactions: Array.from({ length: 2001 }, () => row(ago(1), 1)) }, 'TOO_MANY_TRANSACTIONS'],
      [{ transactions: [{ ...row(ago(1), 1), merchant: '' }] }, 'BAD_REQUEST'],
      [{ startDay: ago(367) }, 'BAD_REQUEST'],
      [{ startDay: 'yesterday' }, 'BAD_REQUEST'],
    ];
    for (const [change, reason] of reasons) expect(reasonOf(await rejection(input(change))), reason).toBe(reason);
    expect(await input({ transactions: Array.from({ length: 2000 }, () => row(ago(1), 1)) })).toMatchObject({
      transactionCount: 2000,
    });
  });
});

describe('daily account holdings', () => {
  it('replaces a range idempotently, paginates QueryAccountHoldings, and rejects 100x quantity anomalies', async () => {
    const startDay = ago(5);
    const endDay = ago(1);
    await h.replaceAccountBalances({
      start_day: startDay,
      end_day: endDay,
      balances: [
        {
          day: ago(3),
          account: 'Example Treasury',
          account_ending: '0077',
          kind: 'investment',
          balance_cents: 1_000_000,
        },
      ],
    });
    const first = {
      start_day: startDay,
      end_day: endDay,
      holdings: [
        {
          day: ago(4),
          account: 'Example Stock Plan (0042)',
          account_ending: '',
          security: 'exmp',
          quantity_micros: '100000000',
          price_micros: '150000000',
        },
        {
          day: ago(3),
          account: 'Example Treasury',
          account_ending: '0077',
          security: 'EXBILL',
          quantity_micros: '100000000',
          price_micros: '99500000',
        },
        {
          day: ago(2),
          account: '',
          account_ending: '',
          security: 'EXIDX',
          quantity_micros: '25500000',
          price_micros: '200000000',
        },
      ],
    };
    expect(await h.replaceAccountHoldings(first)).toEqual({ holding_count: 3, changed_count: 0 });
    expect(await h.replaceAccountHoldings(first)).toEqual({ holding_count: 3, changed_count: 0 });
    // Update one price -> changed_count === 1
    const updated = {
      ...first,
      holdings: [first.holdings[0], { ...first.holdings[1], price_micros: '99600000' }, first.holdings[2]],
    };
    expect(await h.replaceAccountHoldings(updated)).toEqual({ holding_count: 3, changed_count: 1 });

    // Paginated read back (pageSize = 2)
    const page1 = await h.api.queryAccountHoldings({ name: 'ledger', startDay, endDay, pageSize: 2 });
    expect(page1.holdings).toHaveLength(2);
    expect(page1.nextPageToken).not.toBe('');
    const page2 = await h.api.queryAccountHoldings({
      name: 'ledger',
      startDay,
      endDay,
      pageSize: 2,
      pageToken: page1.nextPageToken,
    });
    expect(page2.holdings).toHaveLength(1);
    expect(page2.nextPageToken).toBe('');
    expect([...page1.holdings, ...page2.holdings]).toMatchObject([
      {
        day: ago(4),
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        quantityMicros: '100000000',
        priceMicros: '150000000',
      },
      {
        day: ago(3),
        account: 'Example Treasury',
        accountEnding: '0077',
        security: 'EXBILL',
        quantityMicros: '100000000',
        priceMicros: '99600000',
      },
      {
        day: ago(2),
        account: '',
        accountEnding: '',
        security: 'EXIDX',
        quantityMicros: '25500000',
        priceMicros: '200000000',
      },
    ]);

    // Guard #1a: 100x Treasury face-value anomaly vs same-day $10,000 balance is refused and leaves live rows untouched
    const anomalousBalance = {
      start_day: ago(3),
      end_day: ago(3),
      holdings: [
        {
          day: ago(3),
          account: 'Example Treasury',
          account_ending: '0077',
          security: 'EXBILL',
          quantity_micros: '10000000000',
          price_micros: '99500000',
        },
      ],
    };
    expect(await rejection(h.replaceAccountHoldings(anomalousBalance))).toMatchObject({
      message: 'holdings: invalid_input',
    });

    // Guard #1b: 100x day-over-day quantity jump vs prior stored day is refused
    const anomalousJump = {
      start_day: ago(2),
      end_day: ago(1),
      holdings: [
        {
          day: ago(1),
          account: 'Example Treasury',
          account_ending: '0077',
          security: 'EXBILL',
          quantity_micros: '10000000000',
          price_micros: '99600000',
        },
      ],
    };
    expect(await rejection(h.replaceAccountHoldings(anomalousJump))).toMatchObject({
      message: 'holdings: invalid_input',
    });

    // Stored rows remain unchanged after refused calls
    const afterRefusal = await h.api.queryAccountHoldings({ name: 'ledger', startDay, endDay });
    expect(afterRefusal.holdings).toHaveLength(3);
  });
});

describe('what leaves the app', () => {
  it('tells Home its state only, and logs no merchant, account or amount', async () => {
    await h.replace(days(ago(9), ago(0), [spend('a', ago(2), 123_456)]));
    await rejection(h.replace(days(ago(9), ago(0), [spend('a', ago(12), 123_456)])));
    const status = await h.opsStatus();
    expect(status).toMatchObject({ app: 'money', signals: [{ code: 'access_not_configured' }], counters: {} });
    expect(JSON.stringify([status, h.logs])).not.toMatch(/Example|123_?456/);
  });

  it('reports stale active accounts on GetLedger while emitting only counts/days to Home, and clears on change', async () => {
    const startDay = ago(50);
    const endDay = ago(0);
    const balances: feed.AccountBalanceDay[] = [];
    let staleCents = 2_500_000;
    let healthyCents = 500_000;
    for (let offset = 50; offset >= 0; offset -= 1) {
      const day = ago(offset);
      if (offset >= 22 && offset % 2 === 0) staleCents += 1_500;
      if (offset % 2 === 0) healthyCents += 700;
      balances.push(
        {
          day,
          account: 'Example Brokerage',
          account_ending: '0042',
          kind: 'investment',
          balance_cents: staleCents,
        },
        {
          day,
          account: 'Example Checking',
          account_ending: '0011',
          kind: 'checking',
          balance_cents: healthyCents,
        },
      );
    }
    await h.replaceAccountBalances({ start_day: startDay, end_day: endDay, balances });

    const ledger = await h.api.getLedger({ name: 'ledger' });
    expect(ledger.staleAccounts).toEqual([
      expect.objectContaining({
        account: 'Example Brokerage',
        accountEnding: '0042',
        kind: AccountKind.INVESTMENT,
        unchangedDays: 22,
        lastChangedDay: ago(22),
      }),
    ]);

    const status = (await h.opsStatus()) as {
      signals: readonly { code: string; metrics?: Record<string, number> }[];
    };
    expect(status.signals).toContainEqual({
      code: 'account_balance_stale',
      metrics: { stale_accounts: 1, oldest_stale_days: 22 },
    });
    expect(JSON.stringify([status, h.logs])).not.toMatch(/Example Brokerage|0042|2500000/);

    // Updating today's balance by 1 cent clears both GetLedger and Home Ops immediately.
    await h.replaceAccountBalances({
      start_day: ago(0),
      end_day: ago(0),
      balances: [
        {
          day: ago(0),
          account: 'Example Brokerage',
          account_ending: '0042',
          kind: 'investment',
          balance_cents: staleCents + 1,
        },
        {
          day: ago(0),
          account: 'Example Checking',
          account_ending: '0011',
          kind: 'checking',
          balance_cents: healthyCents,
        },
      ],
    });
    expect((await h.api.getLedger({ name: 'ledger' })).staleAccounts).toEqual([]);
    const cleared = (await h.opsStatus()) as { signals: readonly { code: string }[] };
    expect(cleared.signals.map(({ code }) => code)).not.toContain('account_balance_stale');
  });
});

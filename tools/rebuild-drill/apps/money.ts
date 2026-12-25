/** The money ledger: the years imported once, the days handed over, and what everything was worth. */
import type * as feed from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { expect } from 'vitest';
import { statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const DAY_MS = 86_400_000;
const LEDGER = { name: 'ledger' };
const page = (account: Cloud) => account.client('money', MoneyUiService);
/** The UTC day `ago` days before `now`. */
const dayOf = (now: number, ago = 0) => new Date(now - ago * DAY_MS).toISOString().slice(0, 10);

type Row = Partial<feed.LedgerTransaction> & Pick<feed.LedgerTransaction, 'key' | 'day' | 'amount_cents'>;
/** One hand-over, as the assistant makes it: whole days, with the source's own totals. */
async function handOver(account: Cloud, days: readonly [string, string], rows: readonly Row[]): Promise<unknown> {
  const transactions = rows.map((row) => ({
    merchant: `Example Shop ${row.key}`,
    kind: 'spending' as const,
    category: 'Groceries',
    parent_category: 'Food',
    account: 'Example Checking',
    ...row,
  }));
  const sum = (kind: feed.LedgerTransaction_Kind) =>
    transactions.filter((row) => row.kind === kind).reduce((total, { amount_cents }) => total + amount_cents, 0);
  const input: feed.ReplaceLedgerDaysRequest = {
    start_day: days[0],
    end_day: days[1],
    transactions,
    totals: { transaction_count: rows.length, income_cents: 0 - sum('income'), spending_cents: sum('spending') },
  };
  return await account.call({ worker: 'money', object: 'money-v1' }, 'replaceLedgerDays', input);
}

/** Everything the page shows. */
async function shown(account: Cloud) {
  const range = { startDay: '2020-01-01', endDay: dayOf(account.now) };
  const { startDay, endDay, missingRanges, transactionCount, feedTime } = await page(account).getLedger(LEDGER);
  return {
    ledger: { startDay, endDay, missingRanges, transactionCount, feedTime },
    transactions: (await page(account).searchTransactions(range)).transactions,
    worth: (await page(account).queryNetWorth({ ...LEDGER, ...range, startDay: '2024-01-01' })).netWorthDays,
    balances: (await page(account).queryAccountBalances({ ...LEDGER, ...range, startDay: '2024-01-01' })).balances,
    holdings: (await page(account).queryAccountHoldings({ ...LEDGER, ...range, startDay: '2024-01-01' })).holdings,
  };
}
let before: Awaited<ReturnType<typeof shown>> | undefined;

export const money: AppRebuild = {
  name: 'money',
  namespace: 'money-copies',
  async fill(account) {
    await taken(account, () => page(account).getLedger(LEDGER));
    const spent = { kind: Kind.SPENDING, category: 'Travel', parentCategory: 'Fun', account: 'Example Card' };
    // Two years of the export file, with days between them that nobody gave.
    for (const year of ['2024', '2025'])
      await page(account).importLedger({
        ...LEDGER,
        startDay: `${year}-01-01`,
        endDay: `${year}-11-30`,
        transactions: [
          { ...spent, day: `${year}-02-28`, merchant: '例の喫茶店 “北” ☕', amountCents: 1999 },
          { ...spent, day: `${year}-02-28`, merchant: "Chez l'Exemple; DROP", amountCents: 1, accountEnding: '0011' },
          { ...spent, day: `${year}-11-30`, merchant: 'Example Refund', amountCents: -505, excluded: true },
        ],
        requestId: crypto.randomUUID(),
      });
    const { now } = account;
    const days = [dayOf(now, 20), dayOf(now)] as const;
    const rows: Row[] = Array.from({ length: 40 }, (_, index) => ({
      key: `row-${String(index)}`,
      day: dayOf(now, index % 20),
      amount_cents: 100 + index,
      pending: index < 2,
    }));
    rows.push({ key: 'pay', day: days[0], amount_cents: -300_000, kind: 'income', account: 'Example Checking (0022)' });
    rows.push({ key: 'save', day: days[0], amount_cents: 50_000, kind: 'transfer', category: '', parent_category: '' });
    expect(await handOver(account, days, rows)).toMatchObject({ ok: { transaction_count: 42 } });
    const worth: feed.ReplaceNetWorthDaysRequest = {
      start_day: days[0],
      end_day: days[1],
      net_worth_days: [0, 1, 20].map((ago) => ({
        day: dayOf(now, ago),
        assets_cents: 5_000_000 + ago,
        debts_cents: ago,
      })),
    };
    await account.call({ worker: 'money', object: 'money-v1' }, 'replaceNetWorthDays', worth);
    const balances: feed.ReplaceAccountBalancesRequest = {
      start_day: days[0],
      end_day: days[1],
      balances: [
        { day: days[0], account: 'Example Checking', account_ending: '0022', kind: 'checking', balance_cents: 400_000 },
        { day: days[0], account: 'Example Checking', account_ending: '0022', kind: 'loan', balance_cents: 1_200_000 },
        { day: days[0], account: '', account_ending: '', kind: 'savings', balance_cents: 150_000 },
        {
          day: days[1],
          account: 'Example Retirement',
          account_ending: '0099',
          kind: 'retirement_401k',
          balance_cents: 900_000,
        },
      ],
    };
    await account.call({ worker: 'money', object: 'money-v1' }, 'replaceAccountBalances', balances);
    const holdings: feed.ReplaceAccountHoldingsRequest = {
      start_day: days[0],
      end_day: days[1],
      holdings: [
        {
          day: days[1],
          account: 'Example Retirement',
          account_ending: '0099',
          security: 'EXIDX',
          quantity_micros: '45000000',
          price_micros: '200000000',
        },
      ],
    };
    await account.call({ worker: 'money', object: 'money-v1' }, 'replaceAccountHoldings', holdings);
    // The last one did not add up and changed nothing.
    expect(await handOver(account, [days[1], days[0]], [])).toEqual({ refused: 'invalid_input' });
    before = await shown(account);
  },
  // The assistant's daily call finds the new, empty ledger first. Its days are not the ledger.
  early: async (account) => {
    const today = dayOf(account.now);
    const rows = [{ key: 'row-new', day: today, amount_cents: 1 }];
    expect(await handOver(account, [today, today], rows)).toEqual({ refused: 'unavailable' });
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'money');
    return modes['maintenance'] === false && (await page(account).getLedger(LEDGER)).transactionCount > 0;
  },
  async works(account) {
    expect(await shown(account)).toEqual(before);
    const today = dayOf(account.now);
    const rows = [{ key: 'row-new', day: today, amount_cents: 1 }];
    expect(await handOver(account, [today, today], rows)).toMatchObject({ ok: { transaction_count: 1 } });
  },
  lost: {
    'MoneyState meta': 'the last refused hand-over; and the days given and the time are those of the first new one',
    'MoneyState requests': 'an import is answered again under its ID for a day, and no backup holds that',
  },
};

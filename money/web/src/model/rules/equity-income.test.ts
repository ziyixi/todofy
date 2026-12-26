/** Synthetic unit tests for Rule 6: employer stock vesting income estimation. */
import { balancesOf, daysFrom, eachDay, entry, holding } from '../../test/ledger.ts';
import { inferBalanceTransfers } from './balance-transfers.ts';
import { countStockSales, estimateEquityIncome } from './equity-income.ts';
import {
  buildAccountKinds,
  EQUITY_INCOME_NAME,
  INCOME,
  SPENDING,
  TRANSFER,
  type BalancePoint,
  type ClassifiedEntry,
} from './types.ts';

const displayName = (account: string) => account;

describe('Rule 6: employer stock vesting income', () => {
  it('estimates equity vesting from stock-plan balance jumps and flags them estimated', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_040_000,
      },
      {
        day: '2026-03-03',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_010_000,
      },
      {
        day: '2026-03-04',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_050_000,
      },
      {
        day: '2026-03-05',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_030_000,
      },
      // Vesting jump (+$10,000)
      {
        day: '2026-03-06',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_030_000,
      },
      {
        day: '2026-03-07',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_060_000,
      },
    ];
    const result = estimateEquityIncome([], balances, displayName, new Set());
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      day: '2026-03-06',
      merchant: EQUITY_INCOME_NAME,
      amountCents: -1_000_000,
      kind: INCOME,
      estimated: true,
      sourceKind: 'equity',
      place: 'Example Stock Plan',
      rule: 'equity-income',
    });
  });

  it('ignores accounts that have transaction rows and ignores transient feed blips', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 2_000_000,
      },
      // 1-day blip that immediately reverts
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-03-03',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 2_010_000,
      },
      // Account with existing transactions
      { day: '2026-03-01', account: 'Active Stock', accountEnding: '', kind: 'stock_plan', balanceCents: 1_000_000 },
      { day: '2026-03-02', account: 'Active Stock', accountEnding: '', kind: 'stock_plan', balanceCents: 2_000_000 },
    ];
    const existing: ClassifiedEntry[] = [
      {
        day: '2026-03-01',
        merchant: 'Fee',
        amountCents: 100,
        kind: SPENDING,
        category: 'Fee',
        parentCategory: '',
        account: 'Active Stock',
        accountEnding: '',
        excluded: false,
      },
    ];
    const result = estimateEquityIncome(existing, balances, displayName, new Set());
    expect(result.entries).toHaveLength(1);
  });

  it('ignores synthetic transfer rows injected by balance-transfers instead of skipping the whole stock-plan account', () => {
    const balances: BalancePoint[] = [
      // Stock-plan account with 0 original raw transactions:
      // - 03-05 -> 03-06: vests +$10,000
      // - 03-10 -> 03-11: transfers $6,000 to brokerage (matched by balance-transfers, injecting a synthetic transfer!)
      // - 04-05 -> 04-06: vests +$10,000
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-03-05',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_020_000,
      },
      {
        day: '2026-03-06',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_020_000,
      },
      {
        day: '2026-03-20',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-03-21',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_400_000,
      },
      {
        day: '2026-04-05',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_420_000,
      },
      {
        day: '2026-04-06',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_420_000,
      },
      {
        day: '2026-03-20',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 2_000_000,
      },
      {
        day: '2026-03-22',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 2_600_000,
      },
    ];
    const afterTransfers = inferBalanceTransfers([], balances, displayName);
    // Sanity check: balance-transfers did inject a synthetic row attached to Example Stock Plan.
    expect(afterTransfers.entries.some((row) => row.account === 'Example Stock Plan')).toBe(true);
    const result = estimateEquityIncome(afterTransfers.entries, balances, displayName, afterTransfers.explainedDeltas);
    const vests = result.entries.filter((row) => row.rule === 'equity-income');
    expect(vests).toHaveLength(2);
    expect(vests.map((row) => [row.day, row.amountCents])).toEqual([
      ['2026-03-06', -1_000_000],
      ['2026-04-06', -1_000_000],
    ]);
  });

  it('counts no step that the share price makes in a day', () => {
    const days = { '2026-03-01': 1_000_000, '2026-03-02': 1_000_000, '2026-03-03': 1_070_000, '2026-03-04': 1_080_000 };
    const balances = balancesOf('Example Stock Plan', 'stock_plan', days);
    expect(estimateEquityIncome([], balances, displayName, new Set()).entries).toEqual([]);
  });

  it('takes the move of the share price off a step where the ledger has the prices', () => {
    const name = 'Example Stock Plan';
    const balances = balancesOf(name, 'stock_plan', { '2026-03-01': 1_000_000, '2026-03-02': 1_200_000 });
    const at = (price: number) => [
      holding('2026-03-01', name, 'EXMP', 0, 100),
      holding('2026-03-02', name, 'EXMP', 0, price),
    ];
    const vests = (price: number) =>
      estimateEquityIncome([], balances, displayName, new Set(), { holdings: at(price) }).entries.map(
        (row) => -row.amountCents,
      );
    expect(vests(120)).toEqual([]);
    expect(vests(100)).toEqual([200_000]);
  });

  it('counts the first vest after the plan was sold empty', () => {
    const days = {
      '2026-03-01': 500_000,
      '2026-03-02': 0,
      '2026-03-20': 0,
      '2026-03-21': 180_000,
      '2026-03-22': 181_000,
    };
    const balances = balancesOf('Example Stock Plan', 'stock_plan', days);
    const { entries } = estimateEquityIncome([], balances, displayName, new Set());
    expect(entries.map((row) => [row.day, -row.amountCents])).toEqual([['2026-03-21', 180_000]]);
  });
});

describe('Rule 6: what a stock plan’s broker sent to the bank', () => {
  const sale = (day: string, more: Partial<ClassifiedEntry> = {}) =>
    entry({ day, merchant: 'Etrade Moneylink', amountCents: -300_000, kind: TRANSFER, ...more });
  const bank = balancesOf('Example Checking', 'checking', { '2026-01-01': 100_000 });
  const count = (rows: readonly ClassifiedEntry[], balances: readonly BalancePoint[] = []) =>
    countStockSales(rows, balances, [], buildAccountKinds([...bank, ...balances])).filter((row) => row.kind === INCOME);

  it('is the income of the time before the plan’s first balance, and a sale of counted shares after it', () => {
    const plan = balancesOf('Example Stock Plan', 'stock_plan', { '2026-03-01': 0, '2026-03-02': 200_000 });
    const counted = count([sale('2026-01-10'), sale('2026-02-10'), sale('2026-03-10')], plan);
    expect(counted.map((row) => row.day)).toEqual(['2026-01-10', '2026-02-10']);
    expect(counted[0]).toMatchObject({ category: EQUITY_INCOME_NAME, estimated: true, sourceKind: 'equity' });
  });

  it('is no income when the owner sends money there too, or has another account there', () => {
    const sent = entry({ day: '2026-01-02', merchant: 'Etrade Transfer', amountCents: 100_000, kind: TRANSFER });
    expect(count([sent, sale('2026-01-10')])).toEqual([]);
    const own = balancesOf('Etrade Brokerage', 'investment', { '2026-01-01': 500_000 });
    expect(count([sale('2026-01-10')], own)).toEqual([]);
  });

  it('is no income on a card, when it is small change, and when it is a purchase', () => {
    const card = balancesOf('Example Card', 'credit', { '2026-01-01': 0 });
    expect(count([sale('2026-01-10', { account: 'Example Card' })], card)).toEqual([]);
    expect(count([sale('2026-01-10', { amountCents: -500 })])).toEqual([]);
    expect(count([sale('2026-01-10', { kind: SPENDING })])).toEqual([]);
  });

  it('is the income of shares sold as they vest, also when the ledger knows the plan', () => {
    const day = (from: string, cents: number) => eachDay(daysFrom(from, 20), () => cents);
    const empty = balancesOf('Example Stock Plan', 'stock_plan', day('2026-03-01', 0));
    expect(count([sale('2026-03-10')], empty)).toHaveLength(1);
    const full = balancesOf('Example Stock Plan', 'stock_plan', day('2026-03-01', 500_000));
    expect(count([sale('2026-03-10'), sale('2026-03-10', { kind: INCOME, category: '投资' })], full)).toEqual([]);
  });
});

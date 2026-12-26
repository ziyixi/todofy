/** Synthetic unit tests for holdings-driven equity vesting, retirement contributions, 100x anomaly guard, and security transfers. */
import { balancesOf, holding } from '../../test/ledger.ts';
import { makeBook } from '../book.ts';
import { buildThreePartSummary } from '../income-summary.ts';
import { monthOf } from '../months.ts';
import { moves, placed } from '../savings.ts';
import { analyzeHoldings, inferSecurityTransfers } from './holdings.ts';
import { classifyLedger } from './index.ts';
import {
  buildAccountKinds,
  EXACT_EQUITY_INCOME_NAME,
  INCOME,
  TRANSFER,
  type BalancePoint,
  type HoldingPoint,
  type RawEntry,
} from './types.ts';

describe('Holdings-driven equity vesting, retirement contributions, and guards', () => {
  it('computes exact equity vesting (new_qty - prev_qty) * same_day_price, and nothing from the units of retirement accounts', () => {
    const balances: BalancePoint[] = [
      // Stock Plan balance rises from $40,000 -> $49,500 (includes +$2,000 price move + 50 shares * $150 = $7,500 vest)
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 4_950_000,
      },
      // 401(k) balance rises from $50,000 -> $52,700 (includes +$1,200 market gain + 7.5 units * $200 = $1,500 deposit)
      {
        day: '2026-03-01',
        account: 'Example 401k',
        accountEnding: '0099',
        kind: 'retirement_401k',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example 401k',
        accountEnding: '0099',
        kind: 'retirement_401k',
        balanceCents: 5_270_000,
      },
      // Roth IRA balance rises from $20,000 -> $20,700 (3.5 units * $200 = $700 deposit)
      {
        day: '2026-03-01',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        kind: 'roth_ira',
        balanceCents: 2_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        kind: 'roth_ira',
        balanceCents: 2_070_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      // Stock Plan: 280 shares @ $142.86 -> 330 shares @ $150.00 (+50 shares * $150 = $7,500 exact!)
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 280_000_000,
        priceMicros: 142_857_143,
      },
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 330_000_000,
        priceMicros: 150_000_000,
      },
      // 401(k): 256.410256 units @ $195 -> 263.910256 units @ $200 (+7.5 units * $200 = $1,500 exact!)
      {
        day: '2026-03-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'EXIDX',
        unitsMicros: 256_410_256,
        priceMicros: 195_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'EXIDX',
        unitsMicros: 263_910_256,
        priceMicros: 200_000_000,
      },
      // Roth IRA: 100 units @ $200 -> 103.5 units @ $200 (+3.5 units * $200 = $700 exact!)
      {
        day: '2026-03-01',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        unitsMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        unitsMicros: 103_500_000,
        priceMicros: 200_000_000,
      },
    ];

    const classified = classifyLedger([], balances, holdings);
    const equityRows = classified.entries.filter((row) => row.sourceKind === 'equity');
    expect(equityRows).toHaveLength(1);
    expect(equityRows[0]).toMatchObject({
      day: '2026-03-02',
      merchant: EXACT_EQUITY_INCOME_NAME,
      amountCents: -750_000,
      kind: INCOME,
      estimated: false,
      rule: 'equity-income',
    });

    // The units of a 401(k) grow by reinvested dividends and exchanges too: what payroll paid in is read from its balance.
    expect(classified.entries.filter((row) => row.sourceKind === 'retirement')).toEqual([]);

    // Money for a Roth IRA comes from the bank, whose row says it: the units add nothing to it.
    expect(classified.entries.filter((row) => row.account === 'Example Roth IRA')).toEqual([]);
    expect(classified.review).toEqual([]);
  });

  it('guards against 100x short-term Treasury quantity anomalies and stock splits (never counted as income)', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-04-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 1_000_000,
      },
      {
        day: '2026-04-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 1_000_000,
      },
      {
        day: '2026-04-03',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 1_000_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      // Form A: 100x face-value quote ($995,000 implied value inside $10,000 account)
      {
        day: '2026-04-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXBILL',
        unitsMicros: 100_000_000,
        priceMicros: 99_500_000,
      },
      {
        day: '2026-04-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXBILL',
        unitsMicros: 10_000_000_000,
        priceMicros: 99_500_000,
      },
      // Form B: 10:1 stock split (qty x10, price /10, total value unchanged)
      {
        day: '2026-04-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXSPLIT',
        unitsMicros: 10_000_000,
        priceMicros: 1_000_000_000,
      },
      {
        day: '2026-04-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXSPLIT',
        unitsMicros: 100_000_000,
        priceMicros: 100_000_000,
      },
    ];
    const classified = classifyLedger([], balances, holdings);
    expect(classified.entries.filter((row) => row.kind === INCOME)).toEqual([]);
  });

  it('treats same-security cross-brokerage transfers as transfers (NEVER income) and cancels intra-account rebalances', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-05-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 2_000_000,
      },
      {
        day: '2026-05-01',
        account: 'Example Brokerage',
        accountEnding: '0043',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-05-03',
        account: 'Example Brokerage',
        accountEnding: '0043',
        kind: 'investment',
        balanceCents: 6_000_000,
      },
      // 401(k) intra-account rebalance: sell $5,000 Fund A, buy $5,000 Fund B -> $0 net contribution!
      {
        day: '2026-05-01',
        account: 'Example 401k',
        accountEnding: '0099',
        kind: 'retirement_401k',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example 401k',
        accountEnding: '0099',
        kind: 'retirement_401k',
        balanceCents: 4_000_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      // 50 shares of EXMP transferred from Stock Plan -> Brokerage
      {
        day: '2026-05-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 150_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-05-01',
        account: 'Example Brokerage',
        accountEnding: '0043',
        security: 'EXMP',
        unitsMicros: 250_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-05-03',
        account: 'Example Brokerage',
        accountEnding: '0043',
        security: 'EXMP',
        unitsMicros: 300_000_000,
        priceMicros: 200_000_000,
      },
      // Intra-account 401(k) rebalance
      {
        day: '2026-05-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDA',
        unitsMicros: 200_000_000,
        priceMicros: 100_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDA',
        unitsMicros: 150_000_000,
        priceMicros: 100_000_000,
      },
      {
        day: '2026-05-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDB',
        unitsMicros: 200_000_000,
        priceMicros: 100_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDB',
        unitsMicros: 250_000_000,
        priceMicros: 100_000_000,
      },
    ];
    const classified = classifyLedger([], balances, holdings);
    expect(classified.entries.filter((row) => row.kind === INCOME)).toEqual([]);
    // One transfer with both of its sides, and not a second time from the balances.
    expect(classified.entries.map((row) => [row.account, row.amountCents, row.kind, row.rule])).toEqual([
      ['Example Stock Plan', 1_000_000, TRANSFER, 'holdings'],
      ['Example Brokerage', -1_000_000, TRANSFER, 'holdings'],
    ]);
    expect(classified.review).toEqual([]);

    // Paired synthetic out/in legs produce exact net $0 savings (-$10k Stock Plan, +$10k Brokerage) and $10k transfer total.
    const book = makeBook([], { start: '2026-05-01', end: '2026-05-31', missing: [], balances, holdings });
    const bookMoves = moves(book.rows, book.accountKinds);
    expect(bookMoves.reduce((sum, item) => sum + item.cents, 0)).toBe(0);
    expect(placed(bookMoves)).toEqual([
      ['Example Brokerage', 1_000_000],
      ['Example Stock Plan', -1_000_000],
    ]);
    const may = { from: monthOf('2026-05-01'), to: monthOf('2026-05-01') };
    const summary = buildThreePartSummary(book, bookMoves, [], may);
    expect(summary.transfers.count).toBe(1);
    expect(summary.transfers.totalCents).toBe(1_000_000);
    expect(summary.transfers.routes).toEqual([
      {
        label: 'Example Stock Plan → Example Brokerage',
        place: 'Example Brokerage',
        cents: 1_000_000,
        estimated: false,
      },
    ]);
  });

  it('cancels stock-plan sales into settlement funds (zero false equity income) and does not double-count Roth IRA deposits already in transfers', () => {
    const raw: RawEntry[] = [
      {
        day: '2026-06-01',
        merchant: 'Transfer to Example Roth IRA',
        amountCents: 70_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const balances: BalancePoint[] = [
      {
        day: '2026-06-01',
        account: 'Example Checking',
        accountEnding: '0001',
        kind: 'checking',
        balanceCents: 500_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Checking',
        accountEnding: '0001',
        kind: 'checking',
        balanceCents: 430_000,
      },
      {
        day: '2026-06-01',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        kind: 'roth_ira',
        balanceCents: 2_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        kind: 'roth_ira',
        balanceCents: 2_070_000,
      },
      // Stock Plan balance unchanged while selling 50 shares EXMP ($10,000) into settlement fund SPAXX ($10,000)
      {
        day: '2026-06-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      // Sale of 50 EXMP @ $200 (-$10,000) into 10,000 SPAXX @ $1 (+$10,000) on same day -> net $0 equity income!
      {
        day: '2026-06-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 150_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-06-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'SPAXX',
        unitsMicros: 0,
        priceMicros: 1_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'SPAXX',
        unitsMicros: 10_000_000_000,
        priceMicros: 1_000_000,
      },
      // Roth IRA unit purchase matching the $700 Checking -> Roth IRA transfer
      {
        day: '2026-06-01',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        unitsMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        unitsMicros: 103_500_000,
        priceMicros: 200_000_000,
      },
    ];
    const book = makeBook(raw, { start: '2026-06-01', end: '2026-06-30', missing: [], balances, holdings });
    const bookMoves = moves(book.rows, book.accountKinds);
    const jun = { from: monthOf('2026-06-01'), to: monthOf('2026-06-01') };
    const summary = buildThreePartSummary(book, bookMoves, [], jun);

    // Zero false equity income from stock sale into settlement fund
    expect(summary.earned.equity.cents).toBe(0);
    // Roth IRA contribution counted ONCE ($700), never doubled to $1,400
    expect(summary.earned.retirement.transferCents).toBe(70_000);
    expect(summary.earned.retirement.totalCents).toBe(70_000);
    expect(placed(bookMoves)).toEqual([['Example Roth IRA', 70_000]]);
  });

  it('falls back to balance estimates on the first holding day and across >14-day holding gaps without double counting consecutive days', () => {
    const balances: BalancePoint[] = [
      // First holding day 2026-03-02 has a $6,000 balance jump, followed by consecutive holding day 2026-03-03 (+$3,000 exact),
      // then a 24-day holding gap where 2026-03-15 has a $5,000 vest balance jump.
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_600_000,
      },
      {
        day: '2026-03-03',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_900_000,
      },
      {
        day: '2026-03-14',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 3_900_000,
      },
      {
        day: '2026-03-15',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 4_400_000,
      },
      {
        day: '2026-03-27',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        kind: 'stock_plan',
        balanceCents: 4_400_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      // Day 1 of holdings (no prior holding day to diff against)
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 240_000_000,
        priceMicros: 150_000_000,
      },
      // Day 2 of holdings: +20 shares * $150 = $3,000 exact
      {
        day: '2026-03-03',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 260_000_000,
        priceMicros: 150_000_000,
      },
      // Resumed 24 days later (gap > 14 days)
      {
        day: '2026-03-27',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: 293_333_333,
        priceMicros: 150_000_000,
      },
    ];
    const classified = classifyLedger([], balances, holdings);
    const equity = classified.entries
      .filter((row) => row.sourceKind === 'equity')
      .map((row) => [row.day, -row.amountCents, row.estimated]);
    expect(equity).toEqual([
      ['2026-03-02', 600_000, true], // first holding day falls back to balance estimate
      ['2026-03-03', 300_000, false], // consecutive holding day uses exact holdings (not double-counted)
      ['2026-03-15', 500_000, true], // >14-day gap falls back to balance estimate
    ]);
  });

  it('leaves a 401(k) whose holdings are unpriced or less than half of its balance to the estimate', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-07-01',
        account: 'Example 401k',
        accountEnding: '0099',
        kind: 'retirement_401k',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-07-02',
        account: 'Example 401k',
        accountEnding: '0099',
        kind: 'retirement_401k',
        balanceCents: 5_150_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      // Unpriced main fund (price = 0) plus tiny 2% priced cash sweep fund
      {
        day: '2026-07-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'TRUST2060',
        unitsMicros: 245_000_000,
        priceMicros: 0,
      },
      {
        day: '2026-07-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'TRUST2060',
        unitsMicros: 252_000_000,
        priceMicros: 0,
      },
      {
        day: '2026-07-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'SWEEP',
        unitsMicros: 1_000_000_000,
        priceMicros: 1_000_000,
      },
      {
        day: '2026-07-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'SWEEP',
        unitsMicros: 1_050_000_000,
        priceMicros: 1_000_000,
      },
    ];
    const result = analyze(balances, holdings);
    expect(result.entries).toEqual([]);
    expect(result.coveredSpans.size).toBe(0);
  });
});

/** The rule alone, for accounts without digits. */
function analyze(balances: readonly BalancePoint[], holdings: readonly HoldingPoint[]) {
  return analyzeHoldings([], {
    balances,
    holdings,
    accountKinds: buildAccountKinds(balances),
    displayName: (account) => account,
    alreadyExplained: new Set(),
  });
}

describe('holdings of a stock plan over time', () => {
  const PLAN = 'Example Stock Plan';
  const planOf = (days: Readonly<Record<string, readonly [number, number]>>) => ({
    balances: balancesOf(
      PLAN,
      'stock_plan',
      Object.fromEntries(Object.entries(days).map(([day, [units, price]]) => [day, units * price * 100])),
    ),
    holdings: Object.entries(days).flatMap(([day, [units, price]]) =>
      units === 0 ? [] : [holding(day, PLAN, 'EXMP', units, price)],
    ),
  });
  const vests = ({ balances, holdings }: ReturnType<typeof planOf>) =>
    analyze(balances, holdings).entries.map((row) => [row.day, -row.amountCents, row.estimated]);

  it('counts the vest after the plan was sold empty, and the first one of a plan that began empty', () => {
    const plan = planOf({
      '2026-03-01': [0, 100],
      '2026-03-02': [20, 100],
      '2026-03-10': [20, 110],
      // Sold: a day without a row, only a balance of 0.
      '2026-03-11': [0, 110],
      '2026-03-20': [0, 110],
      '2026-03-21': [15, 120],
    });
    expect(vests(plan)).toEqual([
      ['2026-03-02', 200_000, false],
      ['2026-03-21', 180_000, false],
    ]);
  });

  it('counts nothing of a price that jumps by 7% in a day', () => {
    expect(vests(planOf({ '2026-03-01': [100, 100], '2026-03-02': [100, 107], '2026-03-03': [100, 103] }))).toEqual([]);
  });

  it('takes a security that is missing for a day for a gap in the data, not for a sale', () => {
    const { balances, holdings } = planOf({
      '2026-03-01': [100, 100],
      '2026-03-02': [100, 100],
      '2026-03-03': [100, 100],
    });
    const withGap = holdings.filter(({ day }) => day !== '2026-03-02');
    expect(vests({ balances, holdings: withGap })).toEqual([]);
    // The same when the balance of that day is 0 too.
    const zero = balances.map((point) => (point.day === '2026-03-02' ? { ...point, balanceCents: 0 } : point));
    expect(vests({ balances: zero, holdings: withGap })).toEqual([]);
  });

  it('reads nothing from a day that has no balance and no holdings', () => {
    const { balances, holdings } = planOf({
      '2026-03-01': [100, 100],
      '2026-03-02': [100, 100],
      '2026-03-20': [100, 100],
    });
    const nothing = holding('2026-03-10', PLAN, 'EXMP', 0, 100);
    expect(vests({ balances, holdings: [...holdings, nothing] })).toEqual([]);
  });

  it('takes a split for no vest', () => {
    expect(vests(planOf({ '2026-03-01': [100, 300], '2026-03-02': [150, 200], '2026-03-03': [150, 201] }))).toEqual([]);
  });
});

describe('cash after the last shares leave a plan', () => {
  const plan = 'Example Stock Plan';
  const before = '2026-03-02';
  const sale = '2026-03-06';
  const later = '2026-03-09';
  const shares = holding(before, plan, 'EXMP', 100, 100);
  const cash = (day: string, dollars: number) => holding(day, plan, 'SPAXX', dollars, 1);
  const vests = (balances: BalancePoint[], rows: HoldingPoint[]) =>
    classifyLedger([], balances, rows)
      .entries.filter((row) => row.sourceKind === 'equity')
      .map((row) => [row.day, -row.amountCents, row.estimated]);

  it.each([105, 115])(
    'uses the same-day price of %i from a different account even when the plan omits the sold position',
    (price) => {
      const proceeds = price * 100;
      const balances = balancesOf(plan, 'stock_plan', { [before]: 1_000_000, [sale]: proceeds * 100 });
      const holdings = [shares, cash(sale, proceeds), holding(sale, 'Example Prices', 'exmp', 0, price)];
      const result = inferSecurityTransfers([], {
        balances,
        holdings,
        accountKinds: buildAccountKinds(balances),
        displayName: (account) => account,
        alreadyExplained: new Set(),
      });
      expect(result.prepared.deltas.find((row) => row.security === 'EXMP')?.priceMicros).toBe(price * 1_000_000);
      expect(vests(balances, holdings)).toEqual([]);
      expect(vests(balances, [...holdings, holding(sale, plan, 'EXMP', 0, price)])).toEqual([]);
    },
  );

  it.each([sale, later])('counts no price gain as income when cash arrives on %s without a sale-day quote', (paid) => {
    const balances = balancesOf(plan, 'stock_plan', { [before]: 1_000_000, [sale]: 0, [paid]: 1_120_000 });
    const rows = [shares, cash(paid, 11_200)];
    expect(vests(balances, rows)).toEqual([]);
    // Neither a recent price carried forward nor a later price is evidence of the price on the sale day.
    expect(
      vests(balances, [
        ...rows,
        holding('2026-03-05', 'Example Prices', 'EXMP', 0, 99),
        holding(later, 'Example Prices', 'EXMP', 0, 98),
      ]),
    ).toEqual([]);
  });

  it.each([true, false])(
    'keeps new shares on the day a sale settles, independent of row order (price known: %s)',
    (known) => {
      const balances = balancesOf(plan, 'stock_plan', { [before]: 1_000_000, [sale]: 1_170_000 });
      const rows = [shares, holding(sale, plan, 'NEW', 5, 100), cash(sale, 11_200)];
      if (known) rows.push(holding(sale, 'Example Prices', 'EXMP', 0, 112));
      for (const order of [rows, rows.toReversed()]) expect(vests(balances, order)).toEqual([[sale, 50_000, false]]);
    },
  );

  it.each([false, true])('routes the whole out-of-range deposit to review, preserving new shares (%s)', (add) => {
    const rows = [holding(before, plan, 'EXMP', 1, 100), cash(sale, 30_100)];
    if (add) rows.push(holding(sale, plan, 'NEW', 5, 100));
    const balances = balancesOf(plan, 'stock_plan', { [before]: 10_000, [sale]: 3_010_000 + (add ? 50_000 : 0) });
    for (const order of [rows, rows.toReversed()]) {
      expect(vests(balances, order)).toEqual(add ? [[sale, 50_000, false]] : []);
      expect(classifyLedger([], balances, order).review).toMatchObject([
        { day: sale, cents: 3_010_000, reason: '股票清仓缺当日报价，现金入账超出前日估值区间，暂不自动计入收入' },
      ]);
    }
  });

  it.each([true, false])('closes a fully settled sale before the next cash deposit (quoted: %s)', (known) => {
    const next = '2026-03-10';
    const balances = balancesOf(plan, 'stock_plan', { [before]: 1_000_000, [sale]: 1_120_000, [next]: 3_120_000 });
    const rows = [shares, cash(sale, 11_200), cash(next, 31_200)];
    if (known) rows.push(holding(sale, 'Example Prices', 'EXMP', 0, 112));
    expect(vests(balances, rows.toReversed())).toEqual([[next, 2_000_000, false]]);
    expect(classifyLedger([], balances, rows).review).toEqual([]);
  });

  it.each([8_499, 8_500])('closes an unquoted sale at the 85% boundary after %i', (paid) => {
    const balances = balancesOf(plan, 'stock_plan', {
      [before]: 1_000_000,
      [sale]: paid * 100,
      [later]: (paid + 500) * 100,
    });
    const rows = [shares, cash(sale, paid), cash(later, paid + 500)];
    expect(vests(balances, rows)).toEqual(paid === 8_500 ? [[later, 50_000, false]] : []);
  });

  it('compares the entire second payment with the remaining unquoted allowance', () => {
    const balances = balancesOf(plan, 'stock_plan', { [before]: 1_000_000, [sale]: 400_000, [later]: 1_501_600 });
    const rows = [shares, cash(sale, 4_000), cash(later, 15_001), holding(later, plan, 'NEW', 1, 15)];
    expect(vests(balances, rows)).toEqual([[later, 1_500, false]]);
    expect(classifyLedger([], balances, rows).review).toMatchObject([{ day: later, cents: 1_100_100 }]);
  });

  it('keeps an open quoted sale intact when an out-of-range unquoted deposit goes to review', () => {
    const balances = balancesOf(plan, 'stock_plan', {
      [before]: 1_010_000,
      [sale]: 3_010_000,
      [later]: 4_010_000,
    });
    const rows = [
      shares,
      holding(before, plan, 'UNQ', 1, 100),
      holding(sale, 'Example Prices', 'EXMP', 0, 100),
      cash(sale, 30_100),
      cash(later, 40_100),
    ];
    for (const order of [rows, rows.toReversed()]) {
      expect(vests(balances, order)).toEqual([]);
      expect(classifyLedger([], balances, order).review).toMatchObject([{ day: sale, cents: 3_010_000 }]);
    }
  });

  it('still enforces the minimum equity income floor when same-day cash goes to review', () => {
    const balances = balancesOf(plan, 'stock_plan', { [before]: 10_000, [sale]: 3_010_100 });
    const rows = [holding(before, plan, 'EXMP', 1, 100), cash(sale, 30_100), holding(sale, plan, 'NEW', 1, 1)];
    expect(vests(balances, rows)).toEqual([]);
    expect(classifyLedger([], balances, rows).review).toMatchObject([{ day: sale, cents: 3_010_000 }]);
  });

  it('allows a 90% and 10% split before releasing the price allowance', () => {
    const next = '2026-03-10';
    const balances = balancesOf(plan, 'stock_plan', {
      [before]: 1_000_000,
      [sale]: 1_008_000,
      [later]: 1_120_000,
      [next]: 1_220_000,
    });
    const rows = [
      shares,
      holding(sale, 'Example Prices', 'EXMP', 0, 112),
      cash(sale, 10_080),
      cash(later, 11_200),
      cash(next, 12_200),
    ];
    expect(vests(balances, rows)).toEqual([[next, 100_000, false]]);
  });

  it('combines sales in either order and releases both at settlement', () => {
    const rows = [shares, holding(before, plan, 'OTHER', 10, 100), cash(sale, 11_000), cash(later, 12_000)];
    const balances = balancesOf(plan, 'stock_plan', { [before]: 1_100_000, [sale]: 1_100_000, [later]: 1_200_000 });
    for (const order of [rows, rows.toReversed()]) {
      expect(vests(balances, order)).toEqual([[later, 100_000, false]]);
      expect(classifyLedger([], balances, order).review).toEqual([]);
    }
  });

  it.each(['2026-03-13', '2026-03-14'])('keeps the seven-day window inclusive on %s', (paid) => {
    const balances = balancesOf(plan, 'stock_plan', { [before]: 1_000_000, [sale]: 0, [paid]: 1_000_000 });
    const rows = [shares, cash(paid, 10_000)];
    expect(vests(balances, rows)).toEqual(paid.endsWith('13') ? [] : [[paid, 1_000_000, false]]);
  });

  it('keeps cash without a recent sale and matches delayed settlement only once', () => {
    const end = '2026-03-16';
    const balances = balancesOf(plan, 'stock_plan', {
      [before]: 1_000_000,
      [sale]: 0,
      [later]: 1_150_000,
      [end]: 1_450_000,
    });
    const rows = [shares, holding(sale, 'Example Prices', 'EXMP', 0, 115), cash(later, 11_500), cash(end, 14_500)];
    expect(vests(balances, rows)).toEqual([[end, 300_000, false]]);
    expect(
      vests(
        balances,
        rows.filter((row) => row.day !== sale),
      ),
    ).toEqual([[end, 300_000, false]]);
  });
});

describe('holdings of a 401(k) over time', () => {
  const PLAN = 'Example 401k';
  const balances = balancesOf(PLAN, 'retirement_401k', { '2026-03-01': 5_000_000, '2026-03-02': 5_100_000 });

  it('reads nothing from rows that only carry a price', () => {
    const prices = [holding('2026-03-01', PLAN, 'EXIDX', 0, 100), holding('2026-03-02', PLAN, 'EXIDX', 0, 102)];
    const result = analyze(balances, prices);
    expect(result.entries).toEqual([]);
    expect(result.coveredSpans.size).toBe(0);
  });
});

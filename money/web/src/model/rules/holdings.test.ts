/** Synthetic unit tests for holdings-driven equity vesting, retirement contributions, 100x anomaly guard, and security transfers. */
import { makeBook } from '../book.ts';
import { buildThreePartSummary } from '../income-summary.ts';
import { monthOf } from '../months.ts';
import { moves, placed } from '../savings.ts';
import { classifyLedger } from './index.ts';
import {
  EXACT_EQUITY_INCOME_NAME,
  EXACT_RETIREMENT_INCOME_NAME,
  INCOME,
  TRANSFER,
  type BalancePoint,
  type HoldingPoint,
  type RawEntry,
} from './types.ts';

describe('Holdings-driven equity vesting, retirement contributions, and guards', () => {
  it('computes exact equity vesting (new_qty - prev_qty) * same_day_price and retirement (new_units - prev_units) * unit_price without balance-jump double counting', () => {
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
        quantityMicros: 280_000_000,
        priceMicros: 142_857_143,
      },
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        quantityMicros: 330_000_000,
        priceMicros: 150_000_000,
      },
      // 401(k): 256.410256 units @ $195 -> 263.910256 units @ $200 (+7.5 units * $200 = $1,500 exact!)
      {
        day: '2026-03-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'EXIDX',
        quantityMicros: 256_410_256,
        priceMicros: 195_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'EXIDX',
        quantityMicros: 263_910_256,
        priceMicros: 200_000_000,
      },
      // Roth IRA: 100 units @ $200 -> 103.5 units @ $200 (+3.5 units * $200 = $700 exact!)
      {
        day: '2026-03-01',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        quantityMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        quantityMicros: 103_500_000,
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

    const retirementIncome = classified.entries.filter((row) => row.kind === INCOME && row.sourceKind === 'retirement');
    expect(retirementIncome).toHaveLength(1);
    expect(retirementIncome[0]).toMatchObject({
      day: '2026-03-02',
      category: EXACT_RETIREMENT_INCOME_NAME,
      amountCents: -150_000,
      estimated: false,
      rule: 'retirement',
    });

    const rothTransfer = classified.entries.find(
      (row) => row.kind === TRANSFER && row.account === 'Example Roth IRA' && row.rule === 'retirement',
    );
    expect(rothTransfer).toMatchObject({ amountCents: -70_000, estimated: false, savingsKind: 'retirement' });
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
        quantityMicros: 100_000_000,
        priceMicros: 99_500_000,
      },
      {
        day: '2026-04-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXBILL',
        quantityMicros: 10_000_000_000,
        priceMicros: 99_500_000,
      },
      // Form B: 10:1 stock split (qty x10, price /10, total value unchanged)
      {
        day: '2026-04-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXSPLIT',
        quantityMicros: 10_000_000,
        priceMicros: 1_000_000_000,
      },
      {
        day: '2026-04-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXSPLIT',
        quantityMicros: 100_000_000,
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
        quantityMicros: 150_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        quantityMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-05-01',
        account: 'Example Brokerage',
        accountEnding: '0043',
        security: 'EXMP',
        quantityMicros: 250_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-05-03',
        account: 'Example Brokerage',
        accountEnding: '0043',
        security: 'EXMP',
        quantityMicros: 300_000_000,
        priceMicros: 200_000_000,
      },
      // Intra-account 401(k) rebalance
      {
        day: '2026-05-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDA',
        quantityMicros: 200_000_000,
        priceMicros: 100_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDA',
        quantityMicros: 150_000_000,
        priceMicros: 100_000_000,
      },
      {
        day: '2026-05-01',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDB',
        quantityMicros: 200_000_000,
        priceMicros: 100_000_000,
      },
      {
        day: '2026-05-02',
        account: 'Example 401k',
        accountEnding: '0099',
        security: 'FUNDB',
        quantityMicros: 250_000_000,
        priceMicros: 100_000_000,
      },
    ];
    const classified = classifyLedger([], balances, holdings);
    expect(classified.entries.filter((row) => row.kind === INCOME)).toEqual([]);
    // Exactly ONE transfer match (never double-counted with inferBalanceTransfers).
    expect(classified.balanceTransfers).toEqual([
      expect.objectContaining({
        fromDisplay: 'Example Stock Plan',
        toDisplay: 'Example Brokerage',
        cents: 1_000_000,
      }),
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
        quantityMicros: 150_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        quantityMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-06-01',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'SPAXX',
        quantityMicros: 0,
        priceMicros: 1_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'SPAXX',
        quantityMicros: 10_000_000_000,
        priceMicros: 1_000_000,
      },
      // Roth IRA unit purchase matching the $700 Checking -> Roth IRA transfer
      {
        day: '2026-06-01',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        quantityMicros: 100_000_000,
        priceMicros: 200_000_000,
      },
      {
        day: '2026-06-02',
        account: 'Example Roth IRA',
        accountEnding: '0098',
        security: 'EXIDX',
        quantityMicros: 103_500_000,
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
});

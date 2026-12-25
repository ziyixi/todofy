/** Synthetic unit tests for the three-part summary (挣到的钱 / 转来转去的钱 / 账面涨跌). */
import { makeBook } from './book.ts';
import { buildThreePartSummary } from './income-summary.ts';
import { monthOf } from './months.ts';
import { INCOME, SPENDING, TRANSFER, type BalancePoint, type RawEntry } from './rules/index.ts';
import { moves } from './savings.ts';
import { worthMonths } from './worth.ts';

describe('buildThreePartSummary', () => {
  it('separates earned income (take-home salary, equity, interest, standalone retirement), internal transfers, and market paper gain/loss', () => {
    const raw: RawEntry[] = [
      {
        day: '2026-01-01',
        merchant: 'Example Employer Payroll',
        amountCents: -500_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-01-05',
        merchant: 'Example Grocer',
        amountCents: 100_000,
        kind: SPENDING,
        category: '买菜',
        parentCategory: '吃',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-01-10',
        merchant: 'Transfer to Example Brokerage',
        amountCents: 200_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-01-12',
        merchant: 'Transfer to Example Roth IRA',
        amountCents: 60_000,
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
        day: '2026-01-01',
        account: 'Example Checking',
        accountEnding: '0001',
        kind: 'checking',
        balanceCents: 1_000_000,
      },
      {
        day: '2026-01-01',
        account: 'Example Brokerage',
        accountEnding: '0002',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-01-01',
        account: 'Example Roth IRA',
        accountEnding: '0003',
        kind: 'roth_ira',
        balanceCents: 2_000_000,
      },
      // Stock plan vest (+$6,000 estimated)
      {
        day: '2026-01-14',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-01-15',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_600_000,
      },
      // 401(k) payroll deposit (+$1,500 estimated)
      {
        day: '2026-01-02',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-01-03',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 4_150_000,
      },
      // Treasury interest (+$320 estimated)
      {
        day: '2026-01-01',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 8_000_000,
      },
      {
        day: '2026-01-31',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 8_032_000,
      },
    ];
    const book = makeBook(raw, { start: '2026-01-01', end: '2026-01-31', missing: [], balances });
    const jan = { from: monthOf('2026-01-01'), to: monthOf('2026-01-01') };
    const bookMoves = moves(book.rows, book.accountKinds);
    // Net worth grows by +$15,000 while saved = $12,820 income - $1,000 spend = $11,820 -> market paper gain = +$3,180
    const worth = worthMonths(
      book,
      [
        { day: '2025-12-31', assetsCents: 20_000_000, debtsCents: 0 },
        { day: '2026-01-31', assetsCents: 21_500_000, debtsCents: 0 },
      ],
      jan,
    );
    const summary = buildThreePartSummary(book, bookMoves, worth, jan);

    // Part 1: 挣到的钱
    expect(summary.earned.salary).toMatchObject({ cents: 500_000, estimated: false });
    expect(summary.earned.equity).toMatchObject({ cents: 600_000, estimated: true });
    expect(summary.earned.interest).toMatchObject({ cents: 32_000, estimated: true });
    expect(summary.earned.retirement).toMatchObject({
      payrollCents: 150_000,
      transferCents: 60_000,
      totalCents: 210_000,
      estimated: true,
    });
    expect(summary.earned.totalIncomeCents).toBe(1_282_000);
    // Market gain (+$3,180) is NEVER counted in earned income!
    expect(summary.market.marketCents).toBe(318_000);
    expect(summary.market.savedCents).toBe(1_182_000);
    expect(summary.market.netWorthChangeCents).toBe(1_500_000);

    // Part 2: 转来转去的钱
    expect(summary.transfers.totalCents).toBe(260_000);
    expect(summary.transfers.routes.some((route) => route.place === 'Example Brokerage')).toBe(true);
  });
});

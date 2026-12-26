/** Synthetic unit tests for the three-part summary (挣到的钱 / 转来转去的钱 / 账面涨跌). */
import { balancesOf, entry } from '../test/ledger.ts';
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
      {
        day: '2026-01-03',
        merchant: 'Employee Contribution',
        amountCents: -150_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example 401k',
        accountEnding: '',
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
      // 401(k) payroll deposit (+$1,500, which the account's own row says)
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
      estimated: false,
      known: true,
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

  it('deduplicates savings->checking inferred transfers with date/amount drift and avoids A -> A or double counting on savings->savings and lonely withdrawals', () => {
    const raw: RawEntry[] = [
      // Checking leg arriving 2 days after balance transfer match and 0.5% off ($995 vs $1,000)
      {
        day: '2026-02-07',
        merchant: 'Transfer from Example Reserve',
        amountCents: -99_500,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      // Two-sided savings -> savings transfer ($500): must appear ONCE as Alpha -> Beta, never Alpha -> Alpha
      {
        day: '2026-02-10',
        merchant: 'Transfer to Savings Beta',
        amountCents: 50_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Savings Alpha',
        accountEnding: '0011',
        excluded: false,
      },
      {
        day: '2026-02-10',
        merchant: 'Transfer from Savings Alpha',
        amountCents: -50_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Savings Beta',
        accountEnding: '0012',
        excluded: false,
      },
      // Lonely withdrawal on a savings account: must NEVER render `Savings Gamma -> Savings Gamma`
      {
        day: '2026-02-15',
        merchant: 'ACH Transfer',
        amountCents: 30_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Savings Gamma',
        accountEnding: '0013',
        excluded: false,
      },
    ];
    const balances: BalancePoint[] = [
      {
        day: '2026-02-04',
        account: 'Example Reserve',
        accountEnding: '0010',
        kind: 'savings',
        balanceCents: 500_000,
      },
      {
        day: '2026-02-05',
        account: 'Example Reserve',
        accountEnding: '0010',
        kind: 'savings',
        balanceCents: 400_000,
      },
      {
        day: '2026-02-04',
        account: 'Example Checking',
        accountEnding: '0001',
        kind: 'checking',
        balanceCents: 200_000,
      },
      {
        day: '2026-02-06',
        account: 'Example Checking',
        accountEnding: '0001',
        kind: 'checking',
        balanceCents: 300_000,
      },
      {
        day: '2026-02-01',
        account: 'Savings Alpha',
        accountEnding: '0011',
        kind: 'savings',
        balanceCents: 300_000,
      },
      {
        day: '2026-02-01',
        account: 'Savings Beta',
        accountEnding: '0012',
        kind: 'savings',
        balanceCents: 300_000,
      },
      {
        day: '2026-02-01',
        account: 'Savings Gamma',
        accountEnding: '0013',
        kind: 'savings',
        balanceCents: 300_000,
      },
    ];

    const book = makeBook(raw, { start: '2026-02-01', end: '2026-02-28', missing: [], balances });
    const feb = { from: monthOf('2026-02-01'), to: monthOf('2026-02-01') };
    const bookMoves = moves(book.rows, book.accountKinds);
    const summary = buildThreePartSummary(book, bookMoves, [], feb);

    // The bank's row counts, not the balance: $995 (Reserve -> Checking, once) + $500 (Alpha -> Beta, deduped!) + $300 (Gamma withdrawal)
    expect(summary.transfers.count).toBe(3);
    expect(summary.transfers.totalCents).toBe(179_500);
    expect(summary.transfers.routes.map((route) => [route.label, route.place, route.cents])).toEqual([
      ['Example Reserve → Example Checking', 'Example Reserve', 99_500],
      ['Savings Alpha → Savings Beta', 'Savings Beta', 50_000],
      ['Savings Gamma → 其他账户', 'Savings Gamma', 30_000],
    ]);
    for (const route of summary.transfers.routes) {
      const [from, to] = route.label.split(' → ');
      expect(from).not.toBe(to);
    }
  });

  const march = { from: monthOf('2026-03-01'), to: monthOf('2026-03-01') };
  const summaryOf = (rows: readonly RawEntry[], balances: readonly BalancePoint[]) => {
    const book = makeBook(rows, { start: '2026-03-01', end: '2026-03-31', missing: [], balances });
    return buildThreePartSummary(book, moves(book.rows, book.accountKinds), [], march);
  };
  const level = (account: string, kind: BalancePoint['kind'], cents: number) =>
    balancesOf(account, kind, { '2026-03-01': cents });

  it('never names an account as its own other side', () => {
    const deposit = entry({
      day: '2026-03-02',
      merchant: 'Example Roth Deposit',
      amountCents: -70_000,
      kind: TRANSFER,
      account: 'Example Roth',
    });
    const { transfers, earned } = summaryOf([deposit], level('Example Roth', 'roth_ira', 2_000_000));
    expect(transfers.routes).toEqual([
      { label: '其他账户 → Example Roth', place: 'Example Roth', cents: 70_000, estimated: false },
    ]);
    expect(earned.retirement.transferCents).toBe(70_000);
  });

  it('counts what a bank or a brokerage sent to a Roth IRA, not what moved there from another retirement account', () => {
    const sent = (account: string, amountCents: number) =>
      entry({
        day: '2026-03-02',
        merchant: `Transfer to Example Roth ${String(amountCents)}`,
        amountCents,
        kind: TRANSFER,
        account,
        accountEnding: '',
      });
    const { earned } = summaryOf(
      [
        sent('Example Checking', 50_000),
        sent('Example Brokerage', 20_000),
        { ...sent('Example Brokerage', -20_000), account: 'Example Roth', merchant: 'Deposit from brokerage' },
        sent('Managed Roth', 400_000),
        sent('Old 401k', 900_000),
      ],
      [
        ...level('Example Checking', 'checking', 1_000_000),
        ...level('Example Roth', 'roth_ira', 2_000_000),
        ...level('Example Brokerage', 'investment', 1_000_000),
        ...level('Managed Roth', 'roth_ira', 1_000_000),
        ...level('Old 401k', 'retirement_401k', 1_000_000),
      ],
    );
    expect(earned.retirement).toMatchObject({ payrollCents: 0, transferCents: 70_000 });
  });

  it('tells "no data" from 0 for the stock and the 401(k) that only balances could show', () => {
    const salary = entry({ day: '2026-03-06', merchant: 'Example Payroll', amountCents: -500_000, kind: INCOME });
    const without = summaryOf([salary], []);
    expect(without.earned.equity).toMatchObject({ cents: 0, known: false });
    expect(without.earned.retirement).toMatchObject({ totalCents: 0, known: false });
    expect(without.earned.salary.known).toBe(true);
    const plans = [...level('Example Stock Plan', 'stock_plan', 0), ...level('Old 401k', 'retirement_401k', 100_000)];
    const watched = summaryOf([salary], plans);
    expect(watched.earned.equity).toMatchObject({ cents: 0, known: true });
    expect(watched.earned.retirement.known).toBe(true);
    // What a plan's broker sent to the bank says it too.
    const sale = entry({ day: '2026-03-10', merchant: 'Etrade Moneylink', amountCents: -300_000, kind: TRANSFER });
    expect(summaryOf([salary, sale], []).earned.equity).toMatchObject({ cents: 300_000, known: true, estimated: true });
  });

  it('keeps what an employer pays into a health account apart from the salary', () => {
    const paidIn = (merchant: string, amountCents: number) =>
      entry({ day: '2026-03-04', merchant, amountCents, kind: TRANSFER, account: 'Example Health Account' });
    const { earned } = summaryOf(
      [paidIn('Employer Contribution', -100_000), paidIn('Employee Contributions', -20_000)],
      level('Example Health Account', 'hsa', 500_000),
    );
    expect(earned.salary.cents).toBe(0);
    expect(earned.other).toMatchObject({ cents: 120_000, groups: ['健康账户存入'] });
  });
});

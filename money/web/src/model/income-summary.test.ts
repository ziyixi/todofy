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

    // $1,000 (Reserve -> Checking, deduped!) + $500 (Alpha -> Beta, deduped!) + $300 (Gamma withdrawal) = $1,800
    expect(summary.transfers.count).toBe(3);
    expect(summary.transfers.totalCents).toBe(180_000);
    expect(summary.transfers.routes.map((route) => [route.label, route.place, route.cents])).toEqual([
      ['Example Reserve → Example Checking', 'Example Reserve', 100_000],
      ['Savings Alpha → Savings Beta', 'Savings Beta', 50_000],
      ['Savings Gamma → 其他账户', 'Savings Gamma', 30_000],
    ]);
    for (const route of summary.transfers.routes) {
      const [from, to] = route.label.split(' → ');
      expect(from).not.toBe(to);
    }
  });

  it('never renders `<Account>（估算） → <Account>` self-routes for estimated retirement transfers', () => {
    // Roth IRA balance rises $700 with no checking leg -> retirement.ts emits an estimated synthetic TRANSFER
    // with merchant `Example Roth IRA存入（估算）` on `Example Roth IRA` (place = `Example Roth IRA`).
    // placeName() strips `存入` leaving `Example Roth IRA（估算）`; TransfersPanel must normalize `（估算）` and
    // never emit `Example Roth IRA（估算） → Example Roth IRA`.
    const raw: RawEntry[] = [
      {
        day: '2026-03-01',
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
        day: '2026-03-15',
        merchant: 'Example Employer Payroll',
        amountCents: -500_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const balances: BalancePoint[] = [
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
    const book = makeBook(raw, { start: '2026-03-01', end: '2026-03-31', missing: [], balances });
    const mar = { from: monthOf('2026-03-01'), to: monthOf('2026-03-01') };
    const bookMoves = moves(book.rows, book.accountKinds);
    const summary = buildThreePartSummary(book, bookMoves, [], mar);

    expect(summary.transfers.routes).toEqual([
      {
        label: '其他账户 → Example Roth IRA',
        place: 'Example Roth IRA',
        cents: 70_000,
        estimated: true,
      },
    ]);
    for (const route of summary.transfers.routes) {
      const [from = '', to = ''] = route.label.split(' → ');
      const clean = (name: string) => name.replace(/\s*[（(]估算[)）]\s*$/u, '').trim();
      expect(clean(from)).not.toBe(clean(to));
      expect(route.label).not.toContain('（估算）');
    }
  });
});

/** End-to-end synthetic pipeline test covering all 8 deterministic classification rules together. */
import { makeBook } from '../book.ts';
import { flowGraph } from '../flow.ts';
import { monthOf } from '../months.ts';
import { moves } from '../savings.ts';
import { worthMonths } from '../worth.ts';
import { balancesOf, holding } from '../../test/ledger.ts';
import {
  accountKey,
  buildAccountKinds,
  classifyLedger,
  EQUITY_INCOME_NAME,
  INCOME,
  SPENDING,
  TRANSFER,
  type BalancePoint,
  type RawEntry,
} from './index.ts';

describe('classifyLedger pipeline (all 8 rules)', () => {
  it('recomputes all 8 rules deterministically without mutating raw inputs', () => {
    const rawEntries: RawEntry[] = [
      // Rule 3: duplicate across old/new card endings
      {
        day: '2026-01-10',
        merchant: 'City Grocery',
        amountCents: 12_000,
        kind: SPENDING,
        category: '买菜',
        parentCategory: '吃',
        account: '日常信用卡',
        accountEnding: '1001',
        excluded: false,
      },
      {
        day: '2026-01-10',
        merchant: 'City Grocery',
        amountCents: 12_000,
        kind: SPENDING,
        category: '买菜',
        parentCategory: '吃',
        account: '日常信用卡',
        accountEnding: '2002',
        excluded: false,
      },
      // Rule 4: 3-row rent bundle
      {
        day: '2026-02-01',
        merchant: '示例公寓',
        amountCents: 220_000,
        kind: SPENDING,
        category: '房租',
        parentCategory: '住',
        account: '房租卡',
        accountEnding: '3003',
        excluded: false,
      },
      {
        day: '2026-02-02',
        merchant: '调整',
        amountCents: -220_000,
        kind: SPENDING,
        category: '其他',
        parentCategory: '其他',
        account: '房租卡',
        accountEnding: '3003',
        excluded: false,
      },
      {
        day: '2026-02-03',
        merchant: '入账',
        amountCents: 220_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: '房租卡',
        accountEnding: '3003',
        excluded: false,
      },
      // Rule 1: investment purchase + same-day reversal
      {
        day: '2026-02-10',
        merchant: 'HSA Mutual Fund Buy',
        amountCents: 80_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: '健康账户',
        accountEnding: '',
        excluded: false,
      },
      {
        day: '2026-02-11',
        merchant: 'Brokerage Order',
        amountCents: 50_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: '活期账户',
        accountEnding: '',
        excluded: false,
      },
      {
        day: '2026-02-11',
        merchant: 'Brokerage Order Reversal',
        amountCents: -50_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: '活期账户',
        accountEnding: '',
        excluded: false,
      },
      // Rule 2: CD maturity payout
      {
        day: '2026-02-20',
        merchant: '定存到期',
        amountCents: -1_030_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: '活期账户',
        accountEnding: '',
        excluded: false,
      },
      // Rule 8: large unrecognized one-off wire
      {
        day: '2026-03-05',
        merchant: 'Mystery Credit 555',
        amountCents: -700_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: '活期账户',
        accountEnding: '',
        excluded: false,
      },
    ];

    const balances: BalancePoint[] = [
      { day: '2026-02-01', account: '健康账户', accountEnding: '', kind: 'hsa', balanceCents: 500_000 },
      // Rule 2: CD closes from $10,000 -> $0
      { day: '2026-02-18', account: '示例定存', accountEnding: '', kind: 'cd', balanceCents: 1_000_000 },
      { day: '2026-02-19', account: '示例定存', accountEnding: '', kind: 'cd', balanceCents: 0 },
      // Rule 5: balance-matched transfer Checking -> Brokerage with missing intermediate day
      { day: '2026-03-01', account: '活期账户', accountEnding: '', kind: 'checking', balanceCents: 2_000_000 },
      { day: '2026-03-03', account: '活期账户', accountEnding: '', kind: 'checking', balanceCents: 1_700_000 },
      { day: '2026-03-02', account: '券商账户', accountEnding: '', kind: 'investment', balanceCents: 3_000_000 },
      { day: '2026-03-04', account: '券商账户', accountEnding: '', kind: 'investment', balanceCents: 3_300_000 },
      // Rule 6: stock plan vesting jump
      { day: '2026-03-10', account: '股票计划', accountEnding: '', kind: 'stock_plan', balanceCents: 2_000_000 },
      { day: '2026-03-11', account: '股票计划', accountEnding: '', kind: 'stock_plan', balanceCents: 3_000_000 },
      // Rule 7 (regular deposit) + Rule 8 (unexplained giant 1-day jump) on 401k
      { day: '2026-03-14', account: '养老401k', accountEnding: '', kind: 'retirement_401k', balanceCents: 4_000_000 },
      { day: '2026-03-15', account: '养老401k', accountEnding: '', kind: 'retirement_401k', balanceCents: 4_150_000 },
      { day: '2026-07-14', account: '养老401k', accountEnding: '', kind: 'retirement_401k', balanceCents: 4_150_000 },
      { day: '2026-07-15', account: '养老401k', accountEnding: '', kind: 'retirement_401k', balanceCents: 5_350_000 },
    ];

    const snapshot = JSON.stringify(rawEntries);
    const classified = classifyLedger(rawEntries, balances);
    // Raw entries are never mutated
    expect(JSON.stringify(rawEntries)).toBe(snapshot);

    // Total spending: only 1 grocery ($120) + 1 merged rent ($2,200) = $2,320
    const spending = classified.entries
      .filter((row) => row.kind === SPENDING)
      .reduce((sum, row) => sum + row.amountCents, 0);
    expect(spending).toBe(232_000);

    // Total income: CD interest ($300) + stock vest ($10,000 est) = $10,300. No salary is in this ledger, so nothing
    // says that the 401(k)'s small rise was a deposit and not its price.
    const income = classified.entries
      .filter((row) => row.kind === INCOME)
      .reduce((sum, row) => sum - row.amountCents, 0);
    expect(income).toBe(1_030_000);

    expect(classified.entries.some((row) => row.merchant === EQUITY_INCOME_NAME && row.estimated === true)).toBe(true);
    expect(classified.entries.some((row) => row.kind === TRANSFER && row.place === '券商账户')).toBe(true);

    // 待查 has BOTH the mystery wire ($7,000) AND the unexplained 401k 1-day jump ($12,000), NOT the CD zeroing!
    expect(classified.review).toHaveLength(2);
    expect(classified.review.map((item) => [item.day, item.cents, item.source])).toEqual([
      ['2026-07-15', 1_200_000, 'balance_jump'],
      ['2026-03-05', 700_000, 'transaction'],
    ]);
  });

  it('treats loan strictly as a liability across all rules, savings, flow and net worth, and separates same-name+mask kinds', () => {
    const rawEntries: RawEntry[] = [
      {
        day: '2026-04-01',
        merchant: '示例工资',
        amountCents: -500_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Bank',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-04-05',
        merchant: '示例房贷还款',
        amountCents: 150_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Bank',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-04-05',
        merchant: '示例房贷入账',
        amountCents: -150_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Mortgage',
        accountEnding: '0088',
        excluded: false,
      },
    ];
    const balances: BalancePoint[] = [
      { day: '2026-04-01', account: 'Example Mortgage', accountEnding: '0088', kind: 'loan', balanceCents: 30_000_000 },
      { day: '2026-04-05', account: 'Example Mortgage', accountEnding: '0088', kind: 'loan', balanceCents: 29_850_000 },
      { day: '2026-04-10', account: 'Example Mortgage', accountEnding: '0088', kind: 'loan', balanceCents: 31_000_000 },
      // Same (account, ending) with two different kinds (checking vs loan) must stay distinct series.
      { day: '2026-04-01', account: 'Example Bank', accountEnding: '0001', kind: 'checking', balanceCents: 800_000 },
      { day: '2026-04-05', account: 'Example Bank', accountEnding: '0001', kind: 'checking', balanceCents: 650_000 },
      { day: '2026-04-01', account: 'Example Bank', accountEnding: '0001', kind: 'loan', balanceCents: 2_000_000 },
      { day: '2026-04-05', account: 'Example Bank', accountEnding: '0001', kind: 'loan', balanceCents: 1_850_000 },
    ];

    const result = classifyLedger(rawEntries, balances);
    expect(result.entries.filter((row) => row.estimated === true)).toEqual([]);
    expect(result.entries.filter((row) => row.kind === INCOME)).toHaveLength(1);
    expect(result.review).toEqual([]);
    expect(result.accountKinds.get('Example Mortgage')).toBe('loan');
    expect(result.accountKinds.has('Example Bank')).toBe(false);

    const book = makeBook(rawEntries, { start: '2026-04-01', end: '2026-04-30', missing: [], balances });
    const april = { from: monthOf('2026-04-01'), to: monthOf('2026-04-01') };
    const bookMoves = moves(book.rows, book.accountKinds);
    expect(bookMoves.some((item) => item.place.includes('Example Mortgage'))).toBe(false);
    const graph = flowGraph(book, { range: april, moves: bookMoves, by: 'category' });
    expect(graph.income).toBe(500_000);
    expect(graph.spending).toBe(0);
    expect(graph.stops.some((stop) => stop.name.includes('Example Mortgage'))).toBe(false);
    const worth = worthMonths(
      book,
      [
        { day: '2026-03-31', assetsCents: 10_000_000, debtsCents: 30_000_000 },
        { day: '2026-04-30', assetsCents: 10_500_000, debtsCents: 30_000_000 },
      ],
      april,
    );
    expect(worth[0]).toMatchObject({ saved: 500_000, change: 500_000, rest: 0 });
  });

  it('produces clean multi-month equity vests, rent bundles, delayed-zero CD interest, and market-adjusted 401k contributions', () => {
    // 3-month synthetic ledger combining all 5 fixed rules:
    // - Monthly payroll on the 1st of Jan/Feb/Mar ($4,000 take-home)
    // - Monthly cross-account rent ($2,400): Jan 3-line cross-account, Feb missing uncat, Mar missing Rent+Other
    // - CD maturity proceeds on 2026-01-20 ($10,400 = $10,000 principal + $400 interest) while CD zeroes 35d later on 02-24
    // - Monthly stock-plan vest (+$8,000) on 01-15, 02-15, 03-15 plus a real $6,000 transfer Stock Plan -> Brokerage on 02-05
    // - Daily market noise (~1%) across Brokerage, Stock Plan, and 401k (must NOT form spurious transfers or fake 401k deposits)
    // - Monthly 401k payroll contribution ($1,500) landing payday+2 on 01-03, 02-03, 03-03 alongside +1%/-0.5%/+1% market moves
    const rawEntries: RawEntry[] = [
      // Payroll (1st of each month)
      ...(['2026-01-01', '2026-02-01', '2026-03-01'] as const).map((day) => ({
        day,
        merchant: 'Example Employer Payroll',
        amountCents: -400_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      })),
      // 401k: what payroll paid in, two days after each payday
      ...(['2026-01-03', '2026-02-03', '2026-03-03'] as const).map((day) => ({
        day,
        merchant: 'Employee Contribution',
        amountCents: -150_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example 401k',
        accountEnding: '',
        excluded: false,
      })),
      // Jan: cross-account 3-line rent bundle
      {
        day: '2026-01-02',
        merchant: 'Example Housing',
        amountCents: 240_000,
        kind: SPENDING,
        category: 'Rent',
        parentCategory: 'Housing',
        account: 'Example Rent Card',
        accountEnding: '0033',
        excluded: false,
      },
      {
        day: '2026-01-03',
        merchant: 'Rent Credit',
        amountCents: -240_000,
        kind: SPENDING,
        category: 'Other',
        parentCategory: 'Other',
        account: 'Example Rent Card',
        accountEnding: '0033',
        excluded: false,
      },
      {
        day: '2026-01-04',
        merchant: 'Housing ACH Pull',
        amountCents: 240_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      // Feb: missing uncategorized ACH leg
      {
        day: '2026-02-02',
        merchant: 'Example Housing',
        amountCents: 240_000,
        kind: SPENDING,
        category: 'Rent',
        parentCategory: 'Housing',
        account: 'Example Rent Card',
        accountEnding: '0033',
        excluded: false,
      },
      {
        day: '2026-02-03',
        merchant: 'Rent Credit',
        amountCents: -240_000,
        kind: SPENDING,
        category: 'Other',
        parentCategory: 'Other',
        account: 'Example Rent Card',
        accountEnding: '0033',
        excluded: false,
      },
      // Mar: missing both Rent and Other legs (only recurring ACH pull)
      {
        day: '2026-03-04',
        merchant: 'Housing ACH Pull',
        amountCents: 240_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      // CD maturity payout on 2026-01-20 (CD balance stays $10,000 until 2026-02-24!)
      {
        day: '2026-01-20',
        merchant: 'Example Bank CD Maturity',
        amountCents: -1_040_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];

    const series = [
      // [day, stockPlan, brokerage, k401, cd]
      ['2026-01-01', 4_000_000, 10_000_000, 5_000_000, 1_000_000],
      ['2026-01-02', 4_040_000, 10_080_000, 5_040_000, 1_000_000],
      // 01-03 (payday+2): market +1.0% (+$504 on 401k) + $1,500 contribution = +$2,004
      ['2026-01-03', 4_000_000, 10_180_800, 5_240_400, 1_000_000],
      ['2026-01-06', 4_040_000, 10_080_000, 5_188_500, 1_000_000],
      ['2026-01-10', 4_000_000, 10_180_000, 5_240_000, 1_000_000],
      ['2026-01-14', 4_040_000, 10_080_000, 5_188_000, 1_000_000],
      // 01-15: stock vest (+$8,000) + non-payday market +2.5% on brokerage & 401k (must NOT create 401k contribution!)
      ['2026-01-15', 4_840_000, 10_332_000, 5_317_700, 1_000_000],
      ['2026-01-20', 4_790_000, 10_230_000, 5_265_000, 1_000_000],
      ['2026-01-31', 4_840_000, 10_330_000, 5_316_000, 1_000_000],
      ['2026-02-01', 4_800_000, 10_230_000, 5_265_000, 1_000_000],
      ['2026-02-02', 4_840_000, 10_330_000, 5_316_000, 1_000_000],
      // 02-03 (payday+2): market -0.5% (-$266 on 401k) + $1,500 contribution = +$1,234
      ['2026-02-03', 4_790_000, 10_278_350, 5_439_420, 1_000_000],
      // 02-05 -> 02-06: real $6,000 transfer Stock Plan -> Brokerage (injects synthetic transfer row!)
      ['2026-02-05', 4_800_000, 10_300_000, 5_450_000, 1_000_000],
      ['2026-02-06', 4_200_000, 10_900_000, 5_460_000, 1_000_000],
      ['2026-02-14', 4_240_000, 10_790_000, 5_405_000, 1_000_000],
      // 02-15: stock vest (+$8,000)
      ['2026-02-15', 5_040_000, 10_900_000, 5_460_000, 1_000_000],
      // 02-23 -> 02-24: CD finally zeroes 35 days after 01-20 arrival
      ['2026-02-23', 5_000_000, 10_800_000, 5_410_000, 1_000_000],
      ['2026-02-24', 5_040_000, 10_900_000, 5_460_000, 0],
      ['2026-03-01', 5_000_000, 10_800_000, 5_410_000, 0],
      ['2026-03-02', 5_050_000, 10_900_000, 5_460_000, 0],
      // 03-03 (payday+2): market +1.0% (+$546 on 401k) + $1,500 contribution = +$2,046
      ['2026-03-03', 5_000_000, 11_009_000, 5_664_600, 0],
      ['2026-03-14', 5_050_000, 10_900_000, 5_608_000, 0],
      // 03-15: stock vest (+$8,000)
      ['2026-03-15', 5_850_000, 11_010_000, 5_665_000, 0],
    ] as const;

    const balances: BalancePoint[] = series.flatMap(([day, stock, brok, k401, cd]) => [
      { day, account: 'Example Stock Plan', accountEnding: '', kind: 'stock_plan', balanceCents: stock },
      { day, account: 'Example Brokerage', accountEnding: '', kind: 'investment', balanceCents: brok },
      { day, account: 'Example 401k', accountEnding: '', kind: 'retirement_401k', balanceCents: k401 },
      { day, account: 'Example CD', accountEnding: '0058', kind: 'cd', balanceCents: cd },
    ]);

    const classified = classifyLedger(rawEntries, balances);
    // 1. Exactly 3 monthly equity vests ($8,000 each) despite the 02-05 synthetic transfer on Example Stock Plan.
    const vests = classified.entries.filter((row) => row.rule === 'equity-income');
    expect(vests.map((row) => [row.day, row.amountCents])).toEqual([
      ['2026-01-15', -800_000],
      ['2026-02-15', -800_000],
      ['2026-03-15', -800_000],
    ]);
    // 2. Exactly 3 monthly rent rows ($2,400 each), zero negative Other leftovers, zero uncategorized spending.
    const rents = classified.entries.filter((row) => row.kind === SPENDING && row.category === 'Rent');
    expect(rents.map((row) => [row.day.slice(0, 7), row.amountCents])).toEqual([
      ['2026-01', 240_000],
      ['2026-02', 240_000],
      ['2026-03', 240_000],
    ]);
    expect(classified.entries.filter((row) => row.kind === SPENDING)).toHaveLength(3);
    // 3. CD maturity keeps ONLY $400 interest as income (anchored on 01-20) and $10,000 principal as transfer.
    const cdInterest = classified.entries.filter((row) => row.rule === 'cd-maturity' && row.kind === INCOME);
    expect(cdInterest.map((row) => [row.day, row.amountCents])).toEqual([['2026-01-20', -40_000]]);
    // 4. Only the genuine $6,000 Stock Plan -> Brokerage transfer matched (0 noise transfers!).
    const inferred = classified.entries.filter((row) => row.rule === 'balance-transfers');
    expect(inferred.map((row) => [row.account, row.amountCents, row.estimated])).toEqual([
      ['Example Stock Plan', 600_000, true],
      ['Example Brokerage', -600_000, true],
    ]);
    // 5. Exactly the 3 401k contributions of $1,500 that the account has rows for, and nothing of what the price did.
    const k401Rows = classified.entries.filter((row) => row.sourceKind === 'retirement' && row.kind === INCOME);
    expect(k401Rows.map((row) => [row.day, row.amountCents])).toEqual([
      ['2026-01-03', -150_000],
      ['2026-02-03', -150_000],
      ['2026-03-03', -150_000],
    ]);
    // 6. Zero spurious 待查 items!
    expect(classified.review).toEqual([]);

    // Add an unquoted sale and a bond account to the same full payroll and transfer history.
    const plan = 'Synthetic Employer Plan';
    const combined = classifyLedger(
      rawEntries,
      [
        ...balances,
        ...balancesOf(plan, 'stock_plan', { '2026-01-07': 10_000, '2026-01-08': 3_010_000 }),
        ...balancesOf('Example Treasury', 'investment', { '2026-01-01': 10_000_000, '2026-01-31': 10_042_000 }),
      ],
      [holding('2026-01-07', plan, 'EXMP', 1, 100), holding('2026-01-08', plan, 'SPAXX', 30_100, 1)],
    );
    expect(combined.review).toMatchObject([{ day: '2026-01-08', cents: 3_010_000 }]);
    expect(combined.entries.filter((row) => row.account === plan)).toEqual([]);
    expect(combined.entries.filter((row) => row.sourceKind === 'retirement' && row.kind === INCOME)).toEqual(k401Rows);
    expect(combined.entries.filter((row) => row.rule === 'treasury-interest')).toMatchObject([
      { amountCents: -42_000 },
    ]);

    // End-to-end flowGraph conservation check over the full 3-month window
    const book = makeBook(rawEntries, { start: '2026-01-01', end: '2026-03-31', missing: [], balances });
    const q1 = { from: monthOf('2026-01-01'), to: monthOf('2026-03-01') };
    const graph = flowGraph(book, { range: q1, moves: moves(book.rows, book.accountKinds), by: 'category' });
    // Income = 3*$4,000 payroll + 3*$8,000 vests + $400 CD interest + 3*$1,500 401k = $40,900
    expect(graph.income).toBe(4_090_000);
    // Spending = 3*$2,400 rent = $7,200
    expect(graph.spending).toBe(720_000);
  });
});

describe('buildAccountKinds', () => {
  it('goes by the newest day, and knows nothing of an account that is two kinds on it', () => {
    const name = 'Example Account';
    const other = balancesOf(name, 'other', { '2026-01-01': 100 });
    const plan = balancesOf(name, 'stock_plan', { '2026-01-02': 100 });
    expect(buildAccountKinds([...plan, ...other]).get(accountKey(name, ''))).toBe('stock_plan');
    const twice = balancesOf(name, 'investment', { '2026-01-02': 100 });
    expect(buildAccountKinds([...plan, ...other, ...twice]).size).toBe(0);
  });
});

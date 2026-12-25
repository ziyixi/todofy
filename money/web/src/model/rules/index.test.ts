/** End-to-end synthetic pipeline test covering all 8 deterministic classification rules together. */
import { makeBook } from '../book.ts';
import { flowGraph } from '../flow.ts';
import { monthOf } from '../months.ts';
import { moves } from '../savings.ts';
import { worthMonths } from '../worth.ts';
import {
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

    // Total income: CD interest ($300) + stock vest ($10,000 est) + 401k deposit ($1,500 est) = $11,800
    const income = classified.entries
      .filter((row) => row.kind === INCOME)
      .reduce((sum, row) => sum - row.amountCents, 0);
    expect(income).toBe(1_180_000);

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
    expect(result.balanceTransfers).toEqual([]);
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
});

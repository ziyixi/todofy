/** Rule 8: what is set apart as 待查. Invented accounts and round numbers. */
import { balancesOf, daysFrom, eachDay, entry } from '../../test/ledger.ts';
import { accountKey, INCOME, SPENDING, TRANSFER, type BalancePoint, type ClassifiedEntry } from './types.ts';
import { flagUnrecognized, type UnrecognizedContext } from './unrecognized.ts';

const flag = (
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  more: Partial<UnrecognizedContext> = {},
) => flagUnrecognized(entries, { balances, displayName: (account) => account, explainedDeltas: new Set(), ...more });

describe('Rule 8: large rows', () => {
  it('sets uncategorised spending and one-off unknown income apart, out of both totals', () => {
    const income = (day: string, merchant: string, cents: number) =>
      entry({ day, merchant, amountCents: -cents, kind: INCOME });
    const rows = [
      income('2026-03-05', 'Unknown Wire Credit 8842', 900_000),
      entry({ day: '2026-03-08', merchant: 'Unidentified Debit', amountCents: 450_000, kind: SPENDING }),
      // An income of two months is known, and a small purchase is only unsorted.
      income('2026-02-15', 'Example Employer', 500_000),
      income('2026-03-15', 'Example Employer', 500_000),
      entry({ day: '2026-03-18', merchant: 'Corner Store', amountCents: 90_000, kind: SPENDING }),
    ];
    const { entries, review } = flag(rows, []);
    expect(entries.map((row) => row.merchant)).toEqual(['Example Employer', 'Example Employer', 'Corner Store']);
    expect(review.map((item) => [item.title, item.cents, item.source])).toEqual([
      ['Unidentified Debit', 450_000, 'transaction'],
      ['Unknown Wire Credit 8842', 900_000, 'transaction'],
    ]);
  });
});

describe('Rule 8: balance jumps', () => {
  const plan = balancesOf('Example 401k', 'retirement_401k', { '2026-07-14': 5_000_000, '2026-07-15': 6_200_000 });

  it('asks about a jump that nothing explains, and counts it nowhere', () => {
    const { entries, review } = flag([], plan);
    expect(entries).toEqual([]);
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({
      day: '2026-07-15',
      account: 'Example 401k',
      cents: 1_200_000,
      source: 'balance_jump',
    });
  });

  it('asks nothing where the holdings say what was added', () => {
    const spans = new Map([[accountKey('Example 401k', ''), [{ start: '2026-07-01', end: '2026-07-31' }]]]);
    expect(flag([], plan, { coveredByHoldings: spans }).review).toEqual([]);
  });

  it('asks about cash that is gone, not about a price that fell', () => {
    const { review } = flag(
      [],
      [
        ...balancesOf('Example Stock Plan', 'stock_plan', { '2026-07-10': 8_000_000, '2026-07-11': 7_000_000 }),
        ...balancesOf('Example Brokerage', 'investment', { '2026-07-10': 6_000_000, '2026-07-11': 5_300_000 }),
        ...balancesOf('Example Checking', 'checking', { '2026-07-12': 2_000_000, '2026-07-13': 1_200_000 }),
      ],
    );
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ day: '2026-07-13', account: 'Example Checking', cents: -800_000 });
    expect(review[0]?.reason).toContain('大幅下降');
  });

  it('asks nothing about a jump that is taken back within a week', () => {
    const blip = { '2026-07-10': 5_000_000, '2026-07-11': 8_000_000, '2026-07-14': 5_010_000 };
    expect(flag([], balancesOf('Example Brokerage', 'investment', blip)).review).toEqual([]);
  });

  it('knows a jump by a row of the week before, by several rows, and by a transfer placed there', () => {
    const rise = balancesOf('Example Savings', 'savings', { '2026-07-10': 1_000_000, '2026-07-11': 2_000_000 });
    const into = (day: string, cents: number) =>
      entry({ day, merchant: 'Deposit', amountCents: -cents, kind: TRANSFER, account: 'Example Savings' });
    const placed = entry({
      day: '2026-07-08',
      merchant: 'Bank Transfer',
      amountCents: 1_000_000,
      kind: TRANSFER,
      place: 'Example Savings',
    });
    expect(flag([], rise).review).toHaveLength(1);
    expect(flag([into('2026-07-05', 1_000_000)], rise).review).toEqual([]);
    expect(flag([into('2026-07-10', 400_000), into('2026-07-11', 600_000)], rise).review).toEqual([]);
    expect(flag([placed], rise).review).toEqual([]);
    expect(flag([into('2026-07-11', 300_000)], rise).review).toHaveLength(1);
  });

  it('knows the salary on the day a refused payment came back', () => {
    const balances = balancesOf('Example Checking', 'checking', {
      '2026-07-12': 1_000_000,
      '2026-07-13': 200_000,
      '2026-07-14': 1_400_000,
    });
    const salary = entry({ day: '2026-07-14', merchant: 'Example Payroll', amountCents: -400_000, kind: INCOME });
    expect(flag([salary], balances).review).toEqual([]);
  });

  it('asks about a jump although the money was spent with a row some days later', () => {
    const level = (day: string) => (day < '2026-07-10' ? 1_000_000 : day < '2026-07-14' ? 3_000_000 : 1_800_000);
    const balances = balancesOf('Example Checking', 'checking', eachDay(daysFrom('2026-07-08', 9), level));
    const paid = entry({ day: '2026-07-14', merchant: 'Example Builder', amountCents: 1_200_000, kind: SPENDING });
    const { review } = flag([{ ...paid, category: '装修' }], balances);
    expect(review.map(({ day, cents }) => [day, cents])).toEqual([['2026-07-10', 2_000_000]]);
  });

  it('asks about cash whatever its share, and over a long weekend, but not about a price that did it', () => {
    const large = { '2026-07-10': 25_000_000, '2026-07-11': 27_400_000 };
    expect(flag([], balancesOf('Example Savings', 'savings', large)).review).toHaveLength(1);
    expect(flag([], balancesOf('Example Brokerage', 'investment', large)).review).toEqual([]);
    const gap = { '2026-07-10': 1_000_000, '2026-07-14': 3_000_000 };
    expect(flag([], balancesOf('Example Savings', 'savings', gap)).review).toHaveLength(1);
  });
});

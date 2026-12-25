/** Synthetic unit tests for Rule 8: flagging large unrecognized items & unexplained balance jumps as 待查. */
import { flagUnrecognized } from './unrecognized.ts';
import { INCOME, SPENDING, type BalancePoint, type ClassifiedEntry } from './types.ts';

const displayName = (account: string) => account;

describe('Rule 8: unrecognized items and unexplained balance jumps', () => {
  it('excludes large uncategorized spending and one-off unknown income from totals into 待查', () => {
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-03-05',
        merchant: 'Unknown Wire Credit 8842',
        amountCents: -900_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '',
        excluded: false,
      },
      {
        day: '2026-03-08',
        merchant: 'Unidentified Debit',
        amountCents: 450_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '',
        excluded: false,
      },
      // Recurring income (appears in 2 months) stays recognized
      {
        day: '2026-02-15',
        merchant: 'Example Employer',
        amountCents: -500_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '',
        excluded: false,
      },
      {
        day: '2026-03-15',
        merchant: 'Example Employer',
        amountCents: -500_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '',
        excluded: false,
      },
      // Small uncategorized purchase (< $3,000) stays in unsorted, not 待查
      {
        day: '2026-03-18',
        merchant: 'Corner Store',
        amountCents: 90_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Card',
        accountEnding: '',
        excluded: false,
      },
    ];
    const result = flagUnrecognized(entries, [], displayName, new Set());
    expect(result.entries.map((row) => row.merchant)).toEqual(['Example Employer', 'Example Employer', 'Corner Store']);
    expect(result.review).toHaveLength(2);
    expect(result.review.map((item) => [item.title, item.cents, item.source])).toEqual([
      ['Unidentified Debit', 450_000, 'transaction'],
      ['Unknown Wire Credit 8842', 900_000, 'transaction'],
    ]);
  });

  it('flags unexplained single-day retirement balance jumps as 待查 without adding them to income or spending', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-07-14',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-07-15',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 6_200_000,
      },
    ];
    const result = flagUnrecognized([], balances, displayName, new Set());
    expect(result.entries).toHaveLength(0);
    expect(result.review).toHaveLength(1);
    expect(result.review[0]).toMatchObject({
      day: '2026-07-15',
      account: 'Example 401k',
      cents: 1_200_000,
      source: 'balance_jump',
    });
  });

  it('ignores single-day market drawdowns on market-priced accounts and labels cash drops accurately', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-07-10',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 8_000_000,
      },
      {
        day: '2026-07-11',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 7_000_000,
      },
      {
        day: '2026-07-10',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 6_000_000,
      },
      {
        day: '2026-07-11',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_300_000,
      },
      {
        day: '2026-07-12',
        account: 'Example Checking',
        accountEnding: '',
        kind: 'checking',
        balanceCents: 2_000_000,
      },
      {
        day: '2026-07-13',
        account: 'Example Checking',
        accountEnding: '',
        kind: 'checking',
        balanceCents: 1_200_000,
      },
    ];
    const result = flagUnrecognized([], balances, displayName, new Set());
    expect(result.review).toHaveLength(1);
    expect(result.review[0]).toMatchObject({
      day: '2026-07-13',
      account: 'Example Checking',
      cents: -800_000,
      source: 'balance_jump',
    });
    expect(result.review[0]?.reason).toContain('大幅下降');
  });
});

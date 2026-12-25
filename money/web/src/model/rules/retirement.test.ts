/** Synthetic unit tests for Rule 7: 401(k) and Roth IRA contribution estimation. */
import { estimateRetirementContributions } from './retirement.ts';
import {
  accountKey,
  INCOME,
  SPENDING,
  TRANSFER,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
} from './types.ts';

const displayName = (account: string) => account;

describe('Rule 7: retirement contributions', () => {
  it('estimates regular 401k and Roth IRA deposits as estimated savings, never spending', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-02-01',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-02-02',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_020_000,
      },
      {
        day: '2026-02-03',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_010_000,
      },
      {
        day: '2026-02-04',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_030_000,
      },
      {
        day: '2026-02-05',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_020_000,
      },
      // Biweekly 401k payroll deposit (+$1,500)
      {
        day: '2026-02-06',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_170_000,
      },
      // Roth IRA contribution (+$600)
      { day: '2026-02-01', account: 'Example Roth IRA', accountEnding: '', kind: 'roth_ira', balanceCents: 1_000_000 },
      { day: '2026-02-02', account: 'Example Roth IRA', accountEnding: '', kind: 'roth_ira', balanceCents: 1_060_000 },
    ];
    const kinds = new Map<string, BalanceKind>([
      [accountKey('Example 401k', ''), 'retirement_401k'],
      [accountKey('Example Roth IRA', ''), 'roth_ira'],
    ]);
    const result = estimateRetirementContributions([], balances, kinds, displayName, new Set());
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      day: '2026-02-06',
      kind: INCOME,
      amountCents: -150_000,
      estimated: true,
      savingsKind: 'retirement',
      place: 'Example 401k',
    });
    expect(result.entries[1]).toMatchObject({
      day: '2026-02-02',
      kind: TRANSFER,
      amountCents: -60_000,
      estimated: true,
      savingsKind: 'retirement',
      place: 'Example Roth IRA',
    });
  });

  it('leaves unexplained huge single-day 401k jumps for Rule 8 instead of guessing', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-07-14',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_000_000,
      },
      // Unexplained +$15,000 one-day jump above normal contribution cap
      {
        day: '2026-07-15',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 6_500_000,
      },
    ];
    const kinds = new Map<string, BalanceKind>([[accountKey('Example 401k', ''), 'retirement_401k']]);
    const result = estimateRetirementContributions([], balances, kinds, displayName, new Set());
    expect(result.entries).toHaveLength(0);
    expect(result.explainedDeltas.size).toBe(0);
  });

  it('reclassifies spending rows inside retirement accounts to retirement transfers', () => {
    const kinds = new Map<string, BalanceKind>([[accountKey('Example Roth IRA', ''), 'roth_ira']]);
    const rows: ClassifiedEntry[] = [
      {
        day: '2026-02-10',
        merchant: 'Contribution',
        amountCents: 50_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Roth IRA',
        accountEnding: '',
        excluded: false,
      },
    ];
    const result = estimateRetirementContributions(rows, [], kinds, displayName, new Set());
    expect(result.entries[0]).toMatchObject({ kind: TRANSFER, savingsKind: 'retirement' });
  });
});

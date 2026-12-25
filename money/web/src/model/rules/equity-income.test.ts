/** Synthetic unit tests for Rule 6: employer stock vesting income estimation. */
import { estimateEquityIncome } from './equity-income.ts';
import { EQUITY_INCOME_NAME, INCOME, SPENDING, type BalancePoint, type ClassifiedEntry } from './types.ts';

const displayName = (account: string) => account;

describe('Rule 6: employer stock vesting income', () => {
  it('estimates equity vesting from stock-plan balance jumps and flags them estimated', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_040_000,
      },
      {
        day: '2026-03-03',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_010_000,
      },
      {
        day: '2026-03-04',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_050_000,
      },
      {
        day: '2026-03-05',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_030_000,
      },
      // Vesting jump (+$10,000)
      {
        day: '2026-03-06',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_030_000,
      },
      {
        day: '2026-03-07',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_060_000,
      },
    ];
    const result = estimateEquityIncome([], balances, displayName, new Set());
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      day: '2026-03-06',
      merchant: EQUITY_INCOME_NAME,
      amountCents: -1_000_000,
      kind: INCOME,
      estimated: true,
      sourceKind: 'equity',
      place: 'Example Stock Plan',
      rule: 'equity-income',
    });
  });

  it('ignores accounts that have transaction rows and ignores transient feed blips', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 2_000_000,
      },
      // 1-day blip that immediately reverts
      {
        day: '2026-03-02',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-03-03',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 2_010_000,
      },
      // Account with existing transactions
      { day: '2026-03-01', account: 'Active Stock', accountEnding: '', kind: 'stock_plan', balanceCents: 1_000_000 },
      { day: '2026-03-02', account: 'Active Stock', accountEnding: '', kind: 'stock_plan', balanceCents: 2_000_000 },
    ];
    const existing: ClassifiedEntry[] = [
      {
        day: '2026-03-01',
        merchant: 'Fee',
        amountCents: 100,
        kind: SPENDING,
        category: 'Fee',
        parentCategory: '',
        account: 'Active Stock',
        accountEnding: '',
        excluded: false,
      },
    ];
    const result = estimateEquityIncome(existing, balances, displayName, new Set());
    expect(result.entries).toHaveLength(1);
  });
});

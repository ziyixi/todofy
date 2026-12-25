/** Synthetic unit tests for Rule 6: employer stock vesting income estimation. */
import { inferBalanceTransfers } from './balance-transfers.ts';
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

  it('ignores synthetic transfer rows injected by balance-transfers instead of skipping the whole stock-plan account', () => {
    const balances: BalancePoint[] = [
      // Stock-plan account with 0 original raw transactions:
      // - 03-05 -> 03-06: vests +$10,000
      // - 03-10 -> 03-11: transfers $6,000 to brokerage (matched by balance-transfers, injecting a synthetic transfer!)
      // - 04-05 -> 04-06: vests +$10,000
      {
        day: '2026-03-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_000_000,
      },
      {
        day: '2026-03-05',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_020_000,
      },
      {
        day: '2026-03-06',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_020_000,
      },
      {
        day: '2026-03-20',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-03-21',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_400_000,
      },
      {
        day: '2026-04-05',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 4_420_000,
      },
      {
        day: '2026-04-06',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 5_420_000,
      },
      {
        day: '2026-03-20',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 2_000_000,
      },
      {
        day: '2026-03-22',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 2_600_000,
      },
    ];
    const afterTransfers = inferBalanceTransfers([], balances, displayName);
    // Sanity check: balance-transfers did inject a synthetic row attached to Example Stock Plan.
    expect(afterTransfers.entries.some((row) => row.account === 'Example Stock Plan')).toBe(true);
    const result = estimateEquityIncome(afterTransfers.entries, balances, displayName, afterTransfers.explainedDeltas);
    const vests = result.entries.filter((row) => row.rule === 'equity-income');
    expect(vests).toHaveLength(2);
    expect(vests.map((row) => [row.day, row.amountCents])).toEqual([
      ['2026-03-06', -1_000_000],
      ['2026-04-06', -1_000_000],
    ]);
  });
});

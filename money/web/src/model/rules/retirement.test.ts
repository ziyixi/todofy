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
    // On 02-01 -> 02-02 the peer 401(k) rose +0.4% ($40 market gain on $10,000 Roth IRA), leaving $560 net contribution.
    expect(result.entries[1]).toMatchObject({
      day: '2026-02-02',
      kind: TRANSFER,
      amountCents: -56_000,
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

  it('anchors 401k contributions to payday windows and subtracts estimated market gain/loss', () => {
    // Payroll hits on 2026-03-06 and 2026-03-20.
    // Peer brokerage moves purely with the market (no transfers/tx):
    // - 03-09 (payday+3): market +1.0%, 401k +$2,500 (+1.0% of $100k = $1,000 market gain + $1,500 contribution)
    // - 03-13 (non-payday): market +2.8%, 401k +$2,870 (pure market rally — must NOT count as contribution!)
    // - 03-23 (payday+3): market -0.5%, 401k +$1,000 (-0.5% of $105,370 ≈ -$527 market loss + ~$1,527 contribution)
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-03-06',
        merchant: 'Example Employer Payroll',
        amountCents: -400_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-03-20',
        merchant: 'Example Employer Payroll',
        amountCents: -400_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const series = [
      ['2026-03-02', 10_000_000, 20_000_000],
      ['2026-03-03', 10_050_000, 20_100_000],
      ['2026-03-04', 9_980_000, 19_960_000],
      ['2026-03-05', 10_020_000, 20_040_000],
      ['2026-03-06', 10_000_000, 20_000_000],
      // Payday+3 (Mon 03-09): market +1.0% ($1,000 on 401k) + $1,500 payroll deposit = +$2,500
      ['2026-03-09', 10_250_000, 20_200_000],
      ['2026-03-10', 10_220_000, 20_140_000],
      ['2026-03-11', 10_260_000, 20_220_000],
      ['2026-03-12', 10_250_000, 20_200_000],
      // Non-payday big green market day (+2.8%): pure market appreciation, NOT a contribution!
      ['2026-03-13', 10_537_000, 20_765_600],
      ['2026-03-16', 10_510_000, 20_712_000],
      ['2026-03-17', 10_530_000, 20_751_000],
      ['2026-03-18', 10_520_000, 20_731_000],
      ['2026-03-19', 10_540_000, 20_770_000],
      ['2026-03-20', 10_537_000, 20_765_600],
      // Payday+3 (Mon 03-23): market -0.5% (-$527 on 401k) + $1,527 contribution = +$1,000 net balance change
      ['2026-03-23', 10_637_000, 20_661_772],
    ] as const;
    const balances: BalancePoint[] = series.flatMap(([day, k401, brok]) => [
      { day, account: 'Example 401k', accountEnding: '', kind: 'retirement_401k', balanceCents: k401 },
      { day, account: 'Example Brokerage', accountEnding: '', kind: 'investment', balanceCents: brok },
    ]);
    const kinds = new Map<string, BalanceKind>([
      [accountKey('Example 401k', ''), 'retirement_401k'],
      [accountKey('Example Brokerage', ''), 'investment'],
    ]);
    const result = estimateRetirementContributions(entries, balances, kinds, displayName, new Set());
    const estimated = result.entries.filter((row) => row.estimated === true);
    expect(estimated).toHaveLength(2);
    expect(estimated.map((row) => row.day)).toEqual(['2026-03-09', '2026-03-23']);
    // 03-09: $2,500 delta - $1,000 market gain = $1,500 contribution (not $2,500!)
    expect(estimated[0]?.amountCents).toBe(-150_000);
    // 03-23: $1,000 delta - (-$527) market loss ≈ $1,527 contribution
    expect(Math.abs((estimated[1]?.amountCents ?? 0) - -152_685)).toBeLessThanOrEqual(500);
  });
});

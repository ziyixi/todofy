/** Synthetic unit tests for Rule 5: cross-account balance drop/rise transfer inference. */
import { inferBalanceTransfers } from './balance-transfers.ts';
import { SPENDING, TRANSFER, type BalancePoint, type ClassifiedEntry } from './types.ts';

const displayName = (account: string) => account;

describe('Rule 5: cross-account balance transfer inference', () => {
  it('infers a transfer across accounts even when intermediate balance days are missing', () => {
    const balances: BalancePoint[] = [
      { day: '2026-04-01', account: 'Example Checking', accountEnding: '', kind: 'checking', balanceCents: 2_000_000 },
      // Missing 04-02 and 04-03 on checking
      { day: '2026-04-04', account: 'Example Checking', accountEnding: '', kind: 'checking', balanceCents: 1_500_000 },
      {
        day: '2026-04-02',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 1_000_000,
      },
      // Missing 04-03 and 04-04 on brokerage
      {
        day: '2026-04-05',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 1_502_000,
      },
    ];
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-04-03',
        merchant: 'Online Debit 9981',
        amountCents: 500_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '',
        excluded: false,
      },
    ];
    const result = inferBalanceTransfers(entries, balances, displayName);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      fromDisplay: 'Example Checking',
      toDisplay: 'Example Brokerage',
    });
    expect(result.entries[0]).toMatchObject({
      kind: TRANSFER,
      place: 'Example Brokerage',
      savingsKind: 'investment',
      rule: 'balance-transfers',
    });
    expect(result.explainedDeltas.size).toBe(2);
  });

  it('creates a synthetic transfer when neither account has a transaction row for the matched move', () => {
    const balances: BalancePoint[] = [
      { day: '2026-05-01', account: 'Example Checking', accountEnding: '', kind: 'checking', balanceCents: 1_000_000 },
      { day: '2026-05-02', account: 'Example Checking', accountEnding: '', kind: 'checking', balanceCents: 700_000 },
      { day: '2026-05-01', account: 'Example Roth IRA', accountEnding: '', kind: 'roth_ira', balanceCents: 2_000_000 },
      { day: '2026-05-04', account: 'Example Roth IRA', accountEnding: '', kind: 'roth_ira', balanceCents: 2_300_000 },
    ];
    const result = inferBalanceTransfers([], balances, displayName);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      kind: TRANSFER,
      amountCents: 300_000,
      place: 'Example Roth IRA',
      savingsKind: 'retirement',
    });
  });

  it('marks one-sided checking-to-checking balance transfers with skipMove so savings stay neutral', () => {
    const balances: BalancePoint[] = [
      { day: '2026-06-01', account: 'Checking Alpha', accountEnding: '', kind: 'checking', balanceCents: 1_500_000 },
      { day: '2026-06-02', account: 'Checking Alpha', accountEnding: '', kind: 'checking', balanceCents: 1_100_000 },
      { day: '2026-06-01', account: 'Checking Beta', accountEnding: '', kind: 'checking', balanceCents: 500_000 },
      { day: '2026-06-03', account: 'Checking Beta', accountEnding: '', kind: 'checking', balanceCents: 900_000 },
    ];
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-06-02',
        merchant: 'Online Transfer to Checking Beta',
        amountCents: 400_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Checking Alpha',
        accountEnding: '',
        excluded: false,
      },
    ];
    const result = inferBalanceTransfers(entries, balances, displayName);
    expect(result.matches).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ kind: TRANSFER, skipMove: true, rule: 'balance-transfers' });
    expect(result.entries[0]?.place).toBeUndefined();
  });

  it('refuses to pair routine daily market/cash fluctuations as transfers, while still pairing clear outsized moves', () => {
    // Both market accounts fluctuate ~$1,000-$1,500 daily (~1%-1.5% on $100k).
    // On 06-11 / 06-12 they happen to move -$1,200 and +$1,210 (pure daily noise), NOT a transfer!
    // On 06-15 / 06-16 Checking drops -$6,000 and Brokerage rises +$6,000 (clearly above normal noise on both sides).
    const days = [
      ['2026-06-01', 10_000_000, 10_000_000, 2_000_000],
      ['2026-06-02', 10_120_000, 9_890_000, 1_990_000],
      ['2026-06-03', 9_990_000, 10_010_000, 2_005_000],
      ['2026-06-04', 10_130_000, 9_870_000, 1_995_000],
      ['2026-06-05', 10_000_000, 10_020_000, 2_000_000],
      ['2026-06-08', 10_140_000, 9_880_000, 1_985_000],
      ['2026-06-09', 10_010_000, 10_000_000, 2_000_000],
      ['2026-06-10', 10_130_000, 9_880_000, 1_990_000],
      // Coincident opposite daily noise: Stock Plan -$1,200 on 06-11, Brokerage +$1,210 on 06-12
      ['2026-06-11', 10_010_000, 9_890_000, 1_995_000],
      ['2026-06-12', 10_020_000, 10_011_000, 2_000_000],
      // Genuine outsized transfer: Checking -$6,000 on 06-15 -> Brokerage +$6,000 on 06-16
      ['2026-06-15', 10_040_000, 10_000_000, 1_400_000],
      ['2026-06-16', 10_050_000, 10_600_000, 1_400_000],
    ] as const;
    const balances: BalancePoint[] = days.flatMap(([day, stock, brok, chk]) => [
      { day, account: 'Example Stock Plan', accountEnding: '', kind: 'stock_plan', balanceCents: stock },
      { day, account: 'Example Brokerage', accountEnding: '', kind: 'investment', balanceCents: brok },
      { day, account: 'Example Checking', accountEnding: '', kind: 'checking', balanceCents: chk },
    ]);
    const result = inferBalanceTransfers([], balances, displayName);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      fromDisplay: 'Example Checking',
      toDisplay: 'Example Brokerage',
      day: '2026-06-15',
      cents: 600_000,
    });
  });
});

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
});

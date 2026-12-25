/** Synthetic unit tests for Rule 9: Treasury / bond account interest estimation (`balance_growth - net_transfers`). */
import { classifyLedger } from './index.ts';
import { estimateTreasuryInterest } from './treasury-interest.ts';
import { INCOME, TRANSFER, type BalancePoint, type ClassifiedEntry, type HoldingPoint } from './types.ts';

const displayName = (account: string) => account;

describe('Rule 9: Treasury / bond account interest estimation', () => {
  it('computes monthly interest = balance_growth - net_transfers_in_out and tags rows estimated', () => {
    const balances: BalancePoint[] = [
      // Jan: $100,000 -> $100,420 (no transfers -> $420 interest)
      {
        day: '2026-01-01',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 10_000_000,
      },
      {
        day: '2026-01-31',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 10_042_000,
      },
      // Feb: $100,420 -> $110,850 with +$10,000 transfer in -> $430 interest
      {
        day: '2026-02-28',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 11_085_000,
      },
      // Mar: $110,850 -> $106,300 with -$5,000 withdrawal -> $450 interest
      {
        day: '2026-03-31',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 10_630_000,
      },
    ];
    const entries: ClassifiedEntry[] = [
      // Two-sided Feb deposit ($10,000) — must be counted ONCE, not twice!
      {
        day: '2026-02-10',
        merchant: 'Transfer to Example Treasury',
        amountCents: 1_000_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
        place: 'Example Treasury',
      },
      {
        day: '2026-02-11',
        merchant: 'ACH Deposit',
        amountCents: -1_000_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Treasury',
        accountEnding: '0077',
        excluded: false,
      },
      // One-sided Mar withdrawal (-$5,000 out of Treasury)
      {
        day: '2026-03-15',
        merchant: 'Transfer from Example Treasury',
        amountCents: -500_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
        place: 'Example Treasury',
      },
    ];
    const result = estimateTreasuryInterest(entries, balances, [], displayName);
    const interest = result.filter((row) => row.rule === 'treasury-interest');
    expect(interest.map((row) => [row.day, row.amountCents, row.estimated, row.sourceKind])).toEqual([
      ['2026-01-31', -42_000, true, 'interest'],
      ['2026-02-28', -43_000, true, 'interest'],
      ['2026-03-31', -45_000, true, 'interest'],
    ]);
  });

  it('skips months that already have raw interest income, ignores negative drops, and supports Treasury-holding accounts', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-04-01',
        account: 'Example Bond Sleeve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-04-30',
        account: 'Example Bond Sleeve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_020_000,
      },
      // Account named plainly, identified via SGOV Treasury-only holdings
      {
        day: '2026-04-01',
        account: 'Example Cash Reserve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-04-30',
        account: 'Example Cash Reserve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_018_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      {
        day: '2026-04-15',
        account: 'Example Cash Reserve',
        accountEnding: '',
        security: 'SGOV',
        quantityMicros: 500_000_000,
        priceMicros: 100_000_000,
      },
    ];
    const rawEntries: ClassifiedEntry[] = [
      {
        day: '2026-04-28',
        merchant: 'Treasury Interest Payment',
        amountCents: -20_000,
        kind: INCOME,
        category: '利息',
        parentCategory: '利息',
        account: 'Example Bond Sleeve',
        accountEnding: '',
        excluded: false,
      },
    ];
    const classified = classifyLedger(rawEntries, balances, holdings);
    const estimated = classified.entries.filter((row) => row.rule === 'treasury-interest');
    expect(estimated).toHaveLength(1);
    expect(estimated[0]).toMatchObject({
      account: 'Example Cash Reserve',
      amountCents: -18_000,
      estimated: true,
      sourceKind: 'interest',
    });
  });
});

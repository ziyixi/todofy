/** Synthetic unit tests for Rule 2: CD maturity payout split into principal transfer and interest income. */
import { splitCdMaturity } from './cd-maturity.ts';
import { INCOME, TRANSFER, type BalancePoint, type ClassifiedEntry } from './types.ts';

const displayName = (account: string, ending: string) => (ending === '' ? account : `${account} ··${ending}`);

describe('Rule 2: CD maturity split', () => {
  it('subtracts closed CD last positive balance as principal transfer and keeps only interest as income', () => {
    const balances: BalancePoint[] = [
      { day: '2026-05-01', account: 'Example CD', accountEnding: '0055', kind: 'cd', balanceCents: 1_000_000 },
      { day: '2026-05-15', account: 'Example CD', accountEnding: '0055', kind: 'cd', balanceCents: 0 },
    ];
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-05-16',
        merchant: 'Example Bank CD Maturity',
        amountCents: -1_045_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const { entries: result, explainedDeltas } = splitCdMaturity(entries, balances, displayName);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      kind: TRANSFER,
      amountCents: -1_000_000,
      place: 'Example CD ··0055',
      rule: 'cd-maturity',
    });
    expect(result[1]).toMatchObject({
      kind: INCOME,
      amountCents: -45_000,
      category: '利息',
      rule: 'cd-maturity',
    });
    expect(explainedDeltas.size).toBe(1);
  });

  it('emits only a principal transfer when the CD already accrued interest into its last balance', () => {
    const balances: BalancePoint[] = [
      { day: '2026-06-01', account: 'Example CD', accountEnding: '0056', kind: 'cd', balanceCents: 500_000 },
      { day: '2026-06-10', account: 'Example CD', accountEnding: '0056', kind: 'cd', balanceCents: 0 },
    ];
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-06-11',
        merchant: 'CD Maturity Credit',
        amountCents: -500_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const { entries: result } = splitCdMaturity(entries, balances, displayName);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: TRANSFER, amountCents: -500_000, place: 'Example CD ··0056' });
  });

  it('leaves unrelated income untouched when no closed CD matches', () => {
    const balances: BalancePoint[] = [
      { day: '2026-05-01', account: 'Example CD', accountEnding: '0055', kind: 'cd', balanceCents: 1_000_000 },
      { day: '2026-05-20', account: 'Example CD', accountEnding: '0055', kind: 'cd', balanceCents: 1_000_000 },
    ];
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-05-15',
        merchant: 'Example Employer Payroll',
        amountCents: -400_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    expect(splitCdMaturity(entries, balances, displayName).entries).toEqual(entries);
  });

  it('anchors CD maturity on the proceeds arrival date even when the CD balance zeroes ~1 month later', () => {
    const balances: BalancePoint[] = [
      { day: '2026-03-01', account: 'Example CD', accountEnding: '0058', kind: 'cd', balanceCents: 2_000_000 },
      { day: '2026-04-01', account: 'Example CD', accountEnding: '0058', kind: 'cd', balanceCents: 2_000_000 },
      { day: '2026-05-02', account: 'Example CD', accountEnding: '0058', kind: 'cd', balanceCents: 2_000_000 },
      // CD balance finally zeroes 32 days after proceeds arrived in checking.
      { day: '2026-05-03', account: 'Example CD', accountEnding: '0058', kind: 'cd', balanceCents: 0 },
    ];
    const entries: ClassifiedEntry[] = [
      {
        day: '2026-04-01',
        merchant: 'Example Bank CD Maturity Proceeds',
        amountCents: -2_085_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      // Routine payroll within the 45-day window must never be stolen as a CD payout.
      {
        day: '2026-04-15',
        merchant: 'Example Employer Payroll',
        amountCents: -2_100_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const { entries: result, explainedDeltas } = splitCdMaturity(entries, balances, displayName);
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({
      day: '2026-04-01',
      kind: TRANSFER,
      amountCents: -2_000_000,
      place: 'Example CD ··0058',
      rule: 'cd-maturity',
    });
    expect(result[1]).toMatchObject({
      day: '2026-04-01',
      kind: INCOME,
      amountCents: -85_000,
      category: '利息',
      rule: 'cd-maturity',
    });
    expect(result[2]).toMatchObject({
      day: '2026-04-15',
      merchant: 'Example Employer Payroll',
      kind: INCOME,
      amountCents: -2_100_000,
    });
    expect(explainedDeltas.size).toBe(1);
  });
});

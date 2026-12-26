/** Synthetic unit tests for Rule 2: CD maturity payout split into principal transfer and interest income. */
import { balancesOf, entry } from '../../test/ledger.ts';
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

  it('splits plain non-keyword CD maturity with accrued balance and 62-day zero lag, while still blocking recurring similar-size income', () => {
    const balances: BalancePoint[] = [
      // CD #1 starts at $10,000, accrues interest inside the CD balance up to $10,450, then zeroes 62 days after payout.
      { day: '2026-01-01', account: 'Example CD', accountEnding: '0059', kind: 'cd', balanceCents: 1_000_000 },
      { day: '2026-03-01', account: 'Example CD', accountEnding: '0059', kind: 'cd', balanceCents: 1_030_000 },
      { day: '2026-04-01', account: 'Example CD', accountEnding: '0059', kind: 'cd', balanceCents: 1_045_000 },
      { day: '2026-06-01', account: 'Example CD', accountEnding: '0059', kind: 'cd', balanceCents: 1_045_000 },
      { day: '2026-06-02', account: 'Example CD', accountEnding: '0059', kind: 'cd', balanceCents: 0 },
      // CD #2 ($4,000) zeroes in May; recurring similar-size generic income must NOT be stolen to match it.
      { day: '2026-04-01', account: 'Example CD', accountEnding: '0060', kind: 'cd', balanceCents: 400_000 },
      { day: '2026-05-10', account: 'Example CD', accountEnding: '0060', kind: 'cd', balanceCents: 0 },
    ];
    const entries: ClassifiedEntry[] = [
      // Recurring small generic "Deposit" rows in multiple months must NOT block the large $10,450 one-off "Deposit".
      {
        day: '2026-01-15',
        merchant: 'Deposit',
        amountCents: -2_500,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-02-15',
        merchant: 'Deposit',
        amountCents: -2_500,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-04-01',
        merchant: 'Deposit',
        amountCents: -1_045_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      // Recurring same-size generic income across multiple months must still be blocked from non-keyword CD matching.
      {
        day: '2026-03-05',
        merchant: 'Direct Credit',
        amountCents: -405_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-04-05',
        merchant: 'Direct Credit',
        amountCents: -405_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-05-05',
        merchant: 'Direct Credit',
        amountCents: -405_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
    ];
    const { entries: result } = splitCdMaturity(entries, balances, displayName);
    const cdRows = result.filter((item) => item.rule === 'cd-maturity');
    expect(cdRows).toHaveLength(2);
    expect(cdRows[0]).toMatchObject({
      day: '2026-04-01',
      kind: TRANSFER,
      amountCents: -1_000_000,
      place: 'Example CD ··0059',
    });
    expect(cdRows[1]).toMatchObject({
      day: '2026-04-01',
      kind: INCOME,
      amountCents: -45_000,
      category: '利息',
      sourceKind: 'interest',
    });
    const directCredits = result.filter((item) => item.merchant === 'Direct Credit');
    expect(directCredits).toHaveLength(3);
    expect(directCredits.every((item) => item.kind === INCOME && item.rule === undefined)).toBe(true);
  });

  const paidOut = (cents: number, merchant = 'Deposit') =>
    entry({ day: '2026-05-20', merchant, amountCents: -cents, kind: INCOME });
  const split = (rows: readonly ClassifiedEntry[], balances: readonly BalancePoint[]) =>
    splitCdMaturity(rows, balances, displayName).entries.map((row) => [row.kind, -row.amountCents]);

  it('splits a payout of today although the CD still shows its balance', () => {
    const open = balancesOf('Example CD', 'cd', { '2026-05-01': 1_000_000, '2026-05-20': 1_000_000 });
    expect(split([paidOut(1_035_000)], open)).toEqual([
      [TRANSFER, 1_000_000],
      [INCOME, 35_000],
    ]);
    // Far more than a CD of this size pays: some other income.
    expect(split([paidOut(1_300_000)], open)).toEqual([[INCOME, 1_300_000]]);
  });

  it('counts only the interest that has no row yet when the CD paid it month by month', () => {
    const paid = ['2026-03-01', '2026-04-01'].map((day) =>
      entry({ day, merchant: 'Interest Payment', amountCents: -3_000, kind: INCOME, account: 'Example CD' }),
    );
    const balances = balancesOf('Example CD', 'cd', {
      '2026-02-01': 1_000_000,
      '2026-03-01': 1_003_000,
      '2026-04-01': 1_006_000,
      '2026-05-19': 1_006_000,
      '2026-05-20': 0,
    });
    expect(split([...paid, paidOut(1_009_000)], balances)).toEqual([
      [INCOME, 3_000],
      [INCOME, 3_000],
      [TRANSFER, 1_006_000],
      [INCOME, 3_000],
    ]);
  });

  it('takes a plain transfer for the payout only right when the CD closed, and at the amount it was worth', () => {
    const moved = (day: string, cents: number) =>
      entry({ day, merchant: 'Deposit', amountCents: -cents, kind: TRANSFER });
    const closed = balancesOf('Example CD', 'cd', {
      '2026-01-01': 0,
      '2026-01-02': 1_000_000,
      '2026-05-19': 1_000_000,
      '2026-05-20': 0,
    });
    expect(split([moved('2026-05-20', 1_015_000)], closed)).toEqual([
      [TRANSFER, 1_000_000],
      [INCOME, 15_000],
    ]);
    expect(split([moved('2026-05-02', 1_015_000)], closed)).toEqual([[TRANSFER, 1_015_000]]);
    expect(split([moved('2026-05-20', 1_200_000)], closed)).toEqual([[TRANSFER, 1_200_000]]);
  });
});

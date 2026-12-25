/** Synthetic unit tests for Rule 1: investment/brokerage transfers, HSA fund buys, and same-day reversals. */
import { applyInvestmentRules } from './investments.ts';
import {
  accountKey,
  EXACT_RETIREMENT_INCOME_NAME,
  HEALTH_INCOME_NAME,
  INCOME,
  SPENDING,
  TRANSFER,
  type BalanceKind,
  type ClassifiedEntry,
} from './types.ts';

const entry = (more: Partial<ClassifiedEntry> = {}): ClassifiedEntry => ({
  day: '2026-04-10',
  merchant: 'Example Shop',
  amountCents: 50_000,
  kind: SPENDING,
  category: 'Groceries',
  parentCategory: 'Food',
  account: 'Example Checking',
  accountEnding: '0001',
  excluded: false,
  ...more,
});

const displayName = (account: string) => account;

describe('Rule 1: investments and same-day reversals', () => {
  it('reclassifies transfers into brokerage and investment accounts out of spending', () => {
    const accountKinds = new Map<string, BalanceKind>([
      [accountKey('Example Checking', '0001'), 'checking'],
      [accountKey('Example Brokerage', '0042'), 'investment'],
    ]);
    const result = applyInvestmentRules(
      [
        entry({ merchant: 'ACH to Example Brokerage 0042', amountCents: 200_000, category: '' }),
        entry({ merchant: 'Index Fund Purchase', amountCents: 100_000, category: 'Investments' }),
        entry({ merchant: 'Corner Market', amountCents: 8_000, category: 'Groceries' }),
      ],
      { accountKinds, displayName },
    );
    expect(result[0]).toMatchObject({ kind: TRANSFER, place: 'Example Brokerage', savingsKind: 'investment' });
    expect(result[1]).toMatchObject({ kind: TRANSFER, savingsKind: 'investment' });
    expect(result[2]).toMatchObject({ kind: SPENDING, category: 'Groceries' });
  });

  it('reclassifies HSA fund purchases as internal transfers without affecting medical spending', () => {
    const accountKinds = new Map<string, BalanceKind>([[accountKey('Example HSA', '0077'), 'hsa']]);
    const result = applyInvestmentRules(
      [
        entry({
          account: 'Example HSA',
          accountEnding: '0077',
          merchant: 'Mutual Fund Purchase',
          amountCents: 150_000,
          category: '',
          parentCategory: '',
        }),
        entry({
          account: 'Example HSA',
          accountEnding: '0077',
          merchant: 'City Pharmacy',
          amountCents: 4_500,
          category: 'Medical',
          parentCategory: 'Health',
        }),
      ],
      { accountKinds, displayName },
    );
    expect(result[0]).toMatchObject({ kind: TRANSFER, savingsKind: 'investment', skipMove: true });
    expect(result[1]).toMatchObject({ kind: SPENDING, merchant: 'City Pharmacy' });
  });

  it('cancels same-day equal-and-opposite reversal rows on the same account', () => {
    const accountKinds = new Map<string, BalanceKind>([[accountKey('Example Checking', '0001'), 'checking']]);
    const result = applyInvestmentRules(
      [
        entry({ day: '2026-04-10', merchant: 'Example Brokerage Buy', amountCents: 120_000 }),
        entry({ day: '2026-04-10', merchant: 'Example Brokerage Buy Reversal', amountCents: -120_000 }),
        entry({ day: '2026-04-10', merchant: 'Example Employer', amountCents: -300_000, kind: INCOME }),
        entry({ day: '2026-04-10', merchant: 'Apartment Rent', amountCents: 300_000, category: 'Rent' }),
      ],
      { accountKinds, displayName },
    );
    expect(result).toHaveLength(2);
    expect(result.map((row) => row.merchant)).toEqual(['Example Employer', 'Apartment Rent']);
  });

  it('counts what payroll puts into a health account or a 401(k) as earned, and a fund bought there as no move', () => {
    const accountKinds = new Map<string, BalanceKind>([
      [accountKey('Example Health', ''), 'hsa'],
      [accountKey('Example 401k', ''), 'retirement_401k'],
    ]);
    const at = (account: string, merchant: string, amountCents: number) =>
      entry({ account, accountEnding: '', merchant, amountCents, kind: TRANSFER, category: '', parentCategory: '' });
    const result = applyInvestmentRules(
      [
        at('Example Health', 'Employer Contribution', -100_000),
        at('Example Health', 'Employee Contribution Tax Year', -12_000),
        at('Example 401k', 'Employee Contribution', -80_000),
        at('Example Health', 'Investment EXIDX', 12_000),
        at('Example Health', 'Trustee Transfer', -500_000),
      ],
      { accountKinds, displayName },
    );
    expect(result.map((row) => [row.kind, row.category, row.skipMove ?? false])).toEqual([
      [INCOME, HEALTH_INCOME_NAME, false],
      [INCOME, HEALTH_INCOME_NAME, false],
      [INCOME, EXACT_RETIREMENT_INCOME_NAME, false],
      [TRANSFER, '', true],
      [TRANSFER, '', false],
    ]);
  });
});

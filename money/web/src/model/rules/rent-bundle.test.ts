/** Synthetic unit tests for Rule 4: monthly 3-row rent card bundle merge. */
import { mergeRentBundles } from './rent-bundle.ts';
import { SPENDING, TRANSFER, type ClassifiedEntry } from './types.ts';

const row = (more: Partial<ClassifiedEntry>): ClassifiedEntry => ({
  day: '2026-07-01',
  merchant: 'Example Housing Portal',
  amountCents: 240_000,
  kind: SPENDING,
  category: 'Rent',
  parentCategory: 'Housing',
  account: 'Example Rent Card',
  accountEnding: '0033',
  excluded: false,
  ...more,
});

describe('Rule 4: rent card 3-row bundle', () => {
  it('merges rent + negative other + uncategorized into one net rent row', () => {
    const entries: ClassifiedEntry[] = [
      row({ day: '2026-07-01', amountCents: 240_000, category: 'Rent', parentCategory: 'Housing' }),
      row({
        day: '2026-07-02',
        merchant: 'Rent Adjustment',
        amountCents: -240_000,
        category: 'Other',
        parentCategory: 'Other',
      }),
      row({ day: '2026-07-03', merchant: 'Rent Clearing', amountCents: 245_000, category: '', parentCategory: '' }),
      row({
        day: '2026-07-15',
        merchant: 'Book Store',
        amountCents: 3_000,
        category: 'Books',
        parentCategory: 'Shopping',
      }),
    ];
    const result = mergeRentBundles(entries);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      day: '2026-07-01',
      amountCents: 245_000,
      category: 'Rent',
      parentCategory: 'Housing',
      rule: 'rent-bundle',
    });
    expect(result[1]?.merchant).toBe('Book Store');
  });

  it('handles Chinese categories across month boundaries and leaves normal rent rows alone', () => {
    const entries: ClassifiedEntry[] = [
      row({ day: '2026-08-01', merchant: '公寓房租', amountCents: 230_000, category: '房租', parentCategory: '住' }),
      row({ day: '2026-07-31', merchant: '调整', amountCents: -230_000, category: '其他', parentCategory: '其他' }),
      row({ day: '2026-08-02', merchant: '入账', amountCents: 230_000, category: '', parentCategory: '' }),
      row({ day: '2026-09-01', merchant: '公寓房租', amountCents: 230_000, category: '房租', parentCategory: '住' }),
    ];
    const result = mergeRentBundles(entries);
    expect(result).toHaveLength(2);
    expect(result.map((item) => [item.day, item.amountCents])).toEqual([
      ['2026-08-01', 230_000],
      ['2026-09-01', 230_000],
    ]);
  });

  it('bundles cross-account same-month rent sub-lines and tolerates months missing 1 or 2 sub-lines', () => {
    const entries: ClassifiedEntry[] = [
      // Month 1 (Jan): cross-account 3-line bundle (Rent + Other on Rent Card, ACH debit on Checking)
      row({ day: '2026-01-02', amountCents: 250_000, category: 'Rent', parentCategory: 'Housing' }),
      row({
        day: '2026-01-03',
        merchant: 'Rent Credit',
        amountCents: -250_000,
        category: 'Other',
        parentCategory: 'Other',
      }),
      row({
        day: '2026-01-04',
        merchant: 'Housing ACH Pull',
        amountCents: 252_000,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
      }),
      // Month 2 (Feb): missing uncategorized ACH leg (only Rent + negative Other on Rent Card)
      row({ day: '2026-02-02', amountCents: 250_000, category: 'Rent', parentCategory: 'Housing' }),
      row({
        day: '2026-02-03',
        merchant: 'Rent Credit',
        amountCents: -250_000,
        category: 'Other',
        parentCategory: 'Other',
      }),
      // Month 3 (Mar): missing negative Other leg (Rent on Rent Card + uncategorized ACH on Checking)
      row({ day: '2026-03-02', amountCents: 250_000, category: 'Rent', parentCategory: 'Housing' }),
      row({
        day: '2026-03-04',
        merchant: 'Housing ACH Pull',
        amountCents: 250_000,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
      }),
      // Month 4 (Apr): missing Rent category leg (negative Other on Rent Card + uncategorized ACH on Checking)
      row({
        day: '2026-04-03',
        merchant: 'Rent Credit',
        amountCents: -250_000,
        category: 'Other',
        parentCategory: 'Other',
      }),
      row({
        day: '2026-04-04',
        merchant: 'Housing ACH Pull',
        amountCents: 251_000,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
      }),
      // Month 5 (May): missing both Rent and Other legs (only recurring uncategorized ACH on Checking)
      row({
        day: '2026-05-04',
        merchant: 'Housing ACH Pull',
        amountCents: 250_000,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
      }),
      // Unrelated small uncategorized spend mid-month must stay untouched.
      row({
        day: '2026-05-18',
        merchant: 'Corner Cafe',
        amountCents: 1_500,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
      }),
    ];
    const result = mergeRentBundles(entries);
    const rents = result.filter((item) => item.category === 'Rent');
    expect(rents).toHaveLength(5);
    expect(rents.map((item) => [item.day.slice(0, 7), item.amountCents, item.rule])).toEqual([
      ['2026-01', 252_000, 'rent-bundle'],
      ['2026-02', 250_000, 'rent-bundle'],
      ['2026-03', 250_000, 'rent-bundle'],
      ['2026-04', 251_000, 'rent-bundle'],
      ['2026-05', 250_000, 'rent-bundle'],
    ]);
    expect(result.filter((item) => item.category === 'Other')).toHaveLength(0);
    expect(result.filter((item) => item.category === '')).toHaveLength(1);
    expect(result.find((item) => item.merchant === 'Corner Cafe')?.amountCents).toBe(1_500);
  });

  it('deduplicates cross-account duplicate positive Rent rows within 5 days without collapsing same-account charges', () => {
    const entries: ClassifiedEntry[] = [
      // Month 1 (Jun): identical cross-account Rent charge + checking debit 2 days apart, no negative Other row.
      row({ day: '2026-06-01', amountCents: 250_000, account: 'Example Rent Card', accountEnding: '0033' }),
      row({
        day: '2026-06-03',
        merchant: 'Housing ACH Rent',
        amountCents: 250_000,
        account: 'Example Checking',
        accountEnding: '0001',
      }),
      // Month 2 (Jul): near-identical (+0.8%, within +-2%) cross-account Rent rows 3 days apart.
      row({ day: '2026-07-01', amountCents: 250_000, account: 'Example Rent Card', accountEnding: '0033' }),
      row({
        day: '2026-07-04',
        merchant: 'Housing ACH Rent',
        amountCents: 252_000,
        account: 'Example Checking',
        accountEnding: '0001',
      }),
      // Month 3 (Aug): two positive Rent rows on the SAME account must NOT be collapsed.
      row({ day: '2026-08-01', amountCents: 250_000, account: 'Example Rent Card', accountEnding: '0033' }),
      row({ day: '2026-08-03', amountCents: 250_000, account: 'Example Rent Card', accountEnding: '0033' }),
      // Month 4 (Sep): cross-account Rent rows 9 days apart (>5 days) must NOT be collapsed.
      row({ day: '2026-09-01', amountCents: 250_000, account: 'Example Rent Card', accountEnding: '0033' }),
      row({
        day: '2026-09-10',
        merchant: 'Housing ACH Rent',
        amountCents: 250_000,
        account: 'Example Checking',
        accountEnding: '0001',
      }),
    ];
    const result = mergeRentBundles(entries);
    const activeRent = (month: string) =>
      result.filter((item) => item.day.startsWith(month) && item.kind === SPENDING && !item.excluded);
    const deduped = (month: string) =>
      result.filter((item) => item.day.startsWith(month) && item.kind === TRANSFER && item.excluded);

    expect(activeRent('2026-06')).toHaveLength(1);
    expect(deduped('2026-06')).toHaveLength(1);
    expect(deduped('2026-06')[0]).toMatchObject({ rule: 'rent-bundle', kind: TRANSFER, excluded: true });

    expect(activeRent('2026-07')).toHaveLength(1);
    expect(deduped('2026-07')).toHaveLength(1);
    expect(deduped('2026-07')[0]).toMatchObject({ rule: 'rent-bundle', kind: TRANSFER, excluded: true });

    expect(activeRent('2026-08')).toHaveLength(2);
    expect(deduped('2026-08')).toHaveLength(0);

    expect(activeRent('2026-09')).toHaveLength(2);
    expect(deduped('2026-09')).toHaveLength(0);
  });

  it('leaves a small charge and its refund near a rent as two rows of their own', () => {
    const entries: ClassifiedEntry[] = [
      row({ day: '2026-10-08', merchant: 'Example Travel', amountCents: 4_000, category: '', parentCategory: '' }),
      row({
        day: '2026-10-10',
        merchant: 'Example Travel Credit',
        amountCents: -4_000,
        category: 'Other',
        parentCategory: 'Other',
      }),
      row({ day: '2026-10-12', amountCents: 250_000 }),
    ];
    expect(mergeRentBundles(entries)).toEqual(entries);
  });

  it('keeps small rows filed under Rent, and a refund near them, apart from the uncategorized rent of that month', () => {
    const entries: ClassifiedEntry[] = [
      row({ day: '2026-01-02', merchant: 'Pay*example Portal B', amountCents: 250_000 }),
      row({ day: '2026-02-02', merchant: 'Pay*example Portal B', amountCents: 250_000 }),
      row({
        day: '2026-02-27',
        merchant: 'Example Card Credit',
        amountCents: -8_000,
        category: 'Other',
        parentCategory: 'Other',
        account: 'Example Travel Card',
        accountEnding: '0044',
      }),
      row({
        day: '2026-03-01',
        merchant: 'Example Portal',
        amountCents: 240_000,
        category: '',
        parentCategory: '',
        account: 'Example Travel Card',
        accountEnding: '0044',
      }),
      row({ day: '2026-03-02', merchant: 'Example Water Fee', amountCents: 11_000 }),
      row({ day: '2026-03-12', merchant: 'Example Move-in Fee', amountCents: 35_000 }),
    ];
    const result = mergeRentBundles(entries);
    expect(result).toEqual(
      entries.map((entry) =>
        entry.merchant === 'Example Portal'
          ? { ...entry, category: 'Rent', parentCategory: 'Housing', rule: 'rent-bundle' }
          : entry,
      ),
    );
  });

  it('keeps a bundle whose clearing payment differs from the rent, and a rent in two parts, as one month of rent', () => {
    const credit = { merchant: 'Rent Credit', category: 'Other', parentCategory: 'Other' };
    const pull = { merchant: 'Housing ACH Pull', category: '', parentCategory: '', account: 'Example Checking' };
    const entries: ClassifiedEntry[] = [
      // Paid partly with points.
      row({ day: '2026-01-01', amountCents: 240_000 }),
      row({ ...credit, day: '2026-01-02', amountCents: -240_000 }),
      row({ ...pull, day: '2026-01-03', amountCents: 170_000 }),
      // Two halves, one credit and one payment for both.
      row({ day: '2026-02-01', amountCents: 120_000 }),
      row({ day: '2026-02-01', amountCents: 120_000 }),
      row({ ...credit, day: '2026-02-02', amountCents: -240_000 }),
      row({ ...pull, day: '2026-02-03', amountCents: 240_000 }),
      // A small first month.
      row({ day: '2026-03-01', amountCents: 45_000 }),
      row({ ...credit, day: '2026-03-02', amountCents: -45_000 }),
      row({ ...pull, day: '2026-03-03', amountCents: 45_000 }),
    ];
    expect(mergeRentBundles(entries).map((item) => [item.day, item.category, item.amountCents])).toEqual([
      ['2026-01-01', 'Rent', 170_000],
      ['2026-02-01', 'Rent', 120_000],
      ['2026-02-01', 'Rent', 120_000],
      ['2026-03-01', 'Rent', 45_000],
    ]);
  });

  it('takes no other uncategorized payment for the rent of a month without one', () => {
    const travel = { category: '', parentCategory: '', account: 'Example Travel Card', accountEnding: '0044' };
    const entries: ClassifiedEntry[] = [
      row({ day: '2026-01-02', merchant: 'Pay*example Portal B', amountCents: 250_000 }),
      row({ day: '2026-02-02', merchant: 'Zelle Payment To Example Landlord', amountCents: 250_000 }),
      // As large as a rent and on its usual day, but no name or account that ever paid one.
      row({ ...travel, day: '2026-03-02', merchant: 'Example Furniture', amountCents: 250_000 }),
      // Only words that say how it was paid.
      row({ ...travel, day: '2026-04-02', merchant: 'Zelle Payment', amountCents: 250_000 }),
      // The name of a rent, but in the middle of the month.
      row({ ...travel, day: '2026-05-16', merchant: 'Example Portal', amountCents: 250_000 }),
      // The name of a rent, in a month whose rent is there.
      row({ ...travel, day: '2026-02-04', merchant: 'Example Portal', amountCents: 215_000 }),
    ];
    expect(mergeRentBundles(entries)).toEqual(entries);
  });

  it('leaves a large purchase and its refund alone in a month with only a small row under Rent', () => {
    const entries: ClassifiedEntry[] = [
      row({ day: '2026-01-02', amountCents: 250_000 }),
      row({ day: '2026-01-31', amountCents: 250_000 }),
      row({ day: '2026-02-03', merchant: 'Example Water Fee', amountCents: 6_000 }),
      row({ day: '2026-02-12', merchant: 'Example Store', amountCents: 240_000, category: '', parentCategory: '' }),
      row({ day: '2026-02-18', merchant: 'Example Store', amountCents: -240_000, category: 'Other' }),
    ];
    expect(mergeRentBundles(entries)).toEqual(entries);
  });
});

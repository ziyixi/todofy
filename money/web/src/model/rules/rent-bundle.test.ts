/** Synthetic unit tests for Rule 4: monthly 3-row rent card bundle merge. */
import { mergeRentBundles } from './rent-bundle.ts';
import { SPENDING, type ClassifiedEntry } from './types.ts';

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
});

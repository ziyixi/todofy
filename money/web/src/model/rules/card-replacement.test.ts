/** Synthetic unit tests for Rule 3: card replacement overlap deduplication. */
import { deduplicateCardReplacement } from './card-replacement.ts';
import { SPENDING, type ClassifiedEntry } from './types.ts';

const charge = (day: string, merchant: string, amountCents: number, accountEnding: string): ClassifiedEntry => ({
  day,
  merchant,
  amountCents,
  kind: SPENDING,
  category: 'Dining',
  parentCategory: 'Food',
  account: 'Example Travel Card',
  accountEnding,
  excluded: false,
});

describe('Rule 3: card replacement deduplication', () => {
  it('removes duplicate rows reported under both old and new card endings and keeps the newer card', () => {
    const rows = [
      charge('2025-12-10', 'Corner Bakery #14', 2_400, '1001'),
      charge('2025-12-10', 'CORNER BAKERY', 2_400, '2002'),
      charge('2025-12-12', 'City Transit', 1_500, '1001'),
      charge('2025-12-13', 'City Transit', 1_500, '2002'),
      charge('2026-01-20', 'Airport Coffee', 900, '2002'),
    ];
    const result = deduplicateCardReplacement(rows);
    expect(result).toHaveLength(3);
    expect(result.every((row) => row.accountEnding === '2002')).toBe(true);
    expect(result.map((row) => row.amountCents)).toEqual([2_400, 1_500, 900]);
  });

  it('keeps genuine duplicate amounts on the same card ending or on different card names', () => {
    const rows: ClassifiedEntry[] = [
      charge('2026-02-01', 'Coffee Stand', 600, '2002'),
      charge('2026-02-01', 'Coffee Stand', 600, '2002'),
      { ...charge('2026-02-01', 'Coffee Stand', 600, '3003'), account: 'Example Cash Card' },
    ];
    expect(deduplicateCardReplacement(rows)).toHaveLength(3);
  });
});

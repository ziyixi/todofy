/**
 * Rule 4: Rent card monthly 3-row bundle.
 * Merges the rent card's monthly 3-row pattern (rent charge + negative "Other" adjustment + uncategorized row)
 * on the same account within a short settlement window into one single net rent expense row.
 */
import { accountKey, daysBetween, SPENDING, type ClassifiedEntry } from './types.ts';

const RENT_TEXT = /\brent\b|房租/i;
const OTHER_CATEGORY = /^(?:other|misc|miscellaneous|其他)$/i;
const MAX_BUNDLE_DAYS = 7;

function isRentRow(entry: ClassifiedEntry): boolean {
  if (entry.excluded || entry.kind !== SPENDING || entry.amountCents <= 0) return false;
  return RENT_TEXT.test(entry.category) || RENT_TEXT.test(entry.parentCategory) || RENT_TEXT.test(entry.merchant);
}

function isNegativeOther(entry: ClassifiedEntry): boolean {
  if (entry.excluded || entry.amountCents >= 0) return false;
  if (entry.kind !== SPENDING) return false;
  return OTHER_CATEGORY.test(entry.category) || OTHER_CATEGORY.test(entry.parentCategory);
}

function isUncategorized(entry: ClassifiedEntry): boolean {
  return !entry.excluded && entry.kind === SPENDING && entry.category === '' && entry.amountCents !== 0;
}

interface Candidate {
  readonly otherIndex: number;
  readonly uncatIndex: number;
  readonly score: number;
}

function findBestPair(
  entries: readonly ClassifiedEntry[],
  rentIndex: number,
  consumed: ReadonlySet<number>,
): Candidate | null {
  const rent = entries[rentIndex];
  if (rent === undefined) return null;
  const key = accountKey(rent.account, rent.accountEnding);
  const nearby = entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry, index }) =>
        index !== rentIndex &&
        !consumed.has(index) &&
        accountKey(entry.account, entry.accountEnding) === key &&
        Math.abs(daysBetween(rent.day, entry.day)) <= MAX_BUNDLE_DAYS,
    );
  const others = nearby.filter(({ entry }) => isNegativeOther(entry));
  const uncategorized = nearby.filter(({ entry }) => isUncategorized(entry));
  let best: Candidate | null = null;
  for (const neg of others) {
    for (const uncat of uncategorized) {
      const net = rent.amountCents + neg.entry.amountCents + uncat.entry.amountCents;
      if (net <= 0) continue;
      // Prefer pairs whose negative-other and uncategorized legs offset closely and sit near the rent day.
      const offsetDiff = Math.abs(neg.entry.amountCents + uncat.entry.amountCents);
      const daySpread =
        Math.abs(daysBetween(rent.day, neg.entry.day)) + Math.abs(daysBetween(rent.day, uncat.entry.day));
      const score = offsetDiff * 10 + daySpread;
      if (best === null || score < best.score) best = { otherIndex: neg.index, uncatIndex: uncat.index, score };
    }
  }
  return best;
}

/** Merges each 3-row rent card bundle into one net rent spending row. */
export function mergeRentBundles(entries: readonly ClassifiedEntry[]): ClassifiedEntry[] {
  const consumed = new Set<number>();
  const replacements = new Map<number, ClassifiedEntry>();

  for (let index = 0; index < entries.length; index++) {
    const rent = entries[index];
    if (rent === undefined || consumed.has(index) || !isRentRow(rent)) continue;
    const match = findBestPair(entries, index, consumed);
    if (match === null) continue;
    const neg = entries[match.otherIndex];
    const uncat = entries[match.uncatIndex];
    if (neg === undefined || uncat === undefined) continue;
    consumed.add(index);
    consumed.add(match.otherIndex);
    consumed.add(match.uncatIndex);
    replacements.set(index, {
      ...rent,
      amountCents: rent.amountCents + neg.amountCents + uncat.amountCents,
      category: rent.category || '房租',
      parentCategory: rent.parentCategory || '住',
      rule: 'rent-bundle',
    });
  }

  return entries.flatMap((entry, index) => {
    const merged = replacements.get(index);
    if (merged !== undefined) return [merged];
    return consumed.has(index) ? [] : [entry];
  });
}

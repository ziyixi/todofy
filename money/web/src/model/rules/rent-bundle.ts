/**
 * Rule 4: Rent card monthly bundle (same-account or cross-account, tolerating missing sub-lines).
 * Merges the monthly rent pattern (rent charge + negative "Other" pass-through credit + uncategorized ACH clearing)
 * across accounts within the same settlement window, and cleanly recovers months missing 1 or 2 sub-lines so every
 * month's rent enters spending once without leaving negative "Other" or uncategorized leftovers. Every line of a bundle
 * is about as large as the rent itself: a small refund or fee that lies near a rent is never one, and stays its own row.
 */
import {
  accountKey,
  daysBetween,
  median,
  normalizeMerchant,
  SPENDING,
  TRANSFER,
  type ClassifiedEntry,
} from './types.ts';

const RENT_TEXT = /\brent\b|房租/i;
const OTHER_CATEGORY = /^(?:other|misc|miscellaneous|其他)$/i;
const MAX_BUNDLE_DAYS = 10;
/** A smaller row under Rent (a fee, a move-in charge) is not the month's rent: it has no sub-lines and settles no month. */
const MIN_MONTHLY_RENT_CENTS = 50_000;
/** How far a sub-line may be from the rent. */
const BUNDLE_TOLERANCE = 0.25;
const DAY_OF_MONTH_TOLERANCE = 7;
const CROSS_ACCOUNT_DUP_DAYS = 5;
const CROSS_ACCOUNT_DUP_TOLERANCE = 0.02;

function isRentRow(entry: ClassifiedEntry): boolean {
  if (entry.excluded || entry.kind !== SPENDING || entry.amountCents <= 0) return false;
  return RENT_TEXT.test(entry.category) || RENT_TEXT.test(entry.parentCategory) || RENT_TEXT.test(entry.merchant);
}

/** A row that can be the month's rent, not only a small charge filed under Rent. */
function isMonthlyRent(entry: ClassifiedEntry): boolean {
  return isRentRow(entry) && entry.amountCents >= MIN_MONTHLY_RENT_CENTS;
}

function isNegativeOther(entry: ClassifiedEntry): boolean {
  if (entry.excluded || entry.amountCents >= 0 || entry.kind !== SPENDING) return false;
  return (
    OTHER_CATEGORY.test(entry.category) || OTHER_CATEGORY.test(entry.parentCategory) || RENT_TEXT.test(entry.merchant)
  );
}

function isUncategorized(entry: ClassifiedEntry): boolean {
  return !entry.excluded && entry.kind === SPENDING && entry.category === '' && entry.amountCents !== 0;
}

/** Only a share of the larger amount counts: with a fixed allowance any two small amounts would be close. */
function amountsClose(a: number, b: number, ratio: number): boolean {
  return Math.abs(a - b) <= Math.round(Math.max(Math.abs(a), Math.abs(b)) * ratio);
}

function monthKey(day: string): string {
  return day.slice(0, 7);
}

function dayOfMonth(day: string): number {
  return Number(day.slice(8, 10));
}

function circularDayDiff(a: number, b: number): number {
  const diff = Math.abs(a - b);
  return Math.min(diff, 31 - diff);
}

interface TripleMatch {
  readonly otherIndex: number;
  readonly uncatIndex: number;
  readonly score: number;
}

function findBestTriple(
  entries: readonly ClassifiedEntry[],
  rentIndex: number,
  consumed: ReadonlySet<number>,
): TripleMatch | null {
  const rent = entries[rentIndex];
  if (rent === undefined) return null;
  const rentAcct = accountKey(rent.account, rent.accountEnding);
  const nearby = entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry, index }) =>
        index !== rentIndex && !consumed.has(index) && Math.abs(daysBetween(rent.day, entry.day)) <= MAX_BUNDLE_DAYS,
    );
  const others = nearby.filter(
    ({ entry }) => isNegativeOther(entry) && amountsClose(-entry.amountCents, rent.amountCents, BUNDLE_TOLERANCE),
  );
  const uncategorized = nearby.filter(
    ({ entry }) => isUncategorized(entry) && amountsClose(entry.amountCents, rent.amountCents, BUNDLE_TOLERANCE),
  );
  let best: TripleMatch | null = null;
  for (const neg of others) {
    for (const uncat of uncategorized) {
      const crossAcct =
        accountKey(neg.entry.account, neg.entry.accountEnding) !== rentAcct ||
        accountKey(uncat.entry.account, uncat.entry.accountEnding) !== rentAcct;
      const offsetDiff = Math.min(
        Math.abs(neg.entry.amountCents + uncat.entry.amountCents),
        Math.abs(rent.amountCents + neg.entry.amountCents),
      );
      const daySpread =
        Math.abs(daysBetween(rent.day, neg.entry.day)) + Math.abs(daysBetween(rent.day, uncat.entry.day));
      const score = offsetDiff * 10 + daySpread * 5 + (crossAcct ? 1 : 0);
      if (best === null || score < best.score) best = { otherIndex: neg.index, uncatIndex: uncat.index, score };
    }
  }
  return best;
}

function findBestSingle(
  entries: readonly ClassifiedEntry[],
  rentIndex: number,
  consumed: ReadonlySet<number>,
  predicate: (entry: ClassifiedEntry, rent: ClassifiedEntry) => boolean,
): number {
  const rent = entries[rentIndex];
  if (rent === undefined) return -1;
  const rentAcct = accountKey(rent.account, rent.accountEnding);
  let bestIdx = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  entries.forEach((entry, index) => {
    if (index === rentIndex || consumed.has(index)) return;
    const days = Math.abs(daysBetween(rent.day, entry.day));
    if (days > MAX_BUNDLE_DAYS || !predicate(entry, rent)) return;
    const diff = Math.abs(Math.abs(entry.amountCents) - rent.amountCents);
    const cross = accountKey(entry.account, entry.accountEnding) === rentAcct ? 0 : 1;
    const score = diff * 10 + days * 5 + cross;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = index;
    }
  });
  return bestIdx;
}

interface RentProfile {
  readonly category: string;
  readonly parentCategory: string;
  readonly medianAmount: number;
  readonly medianDay: number;
  readonly monthsWithRent: Set<string>;
  readonly rentMerchants: ReadonlySet<string>;
  readonly uncatMerchants: Set<string>;
  readonly uncatAccounts: Set<string>;
}

function buildRentProfile(
  entries: readonly ClassifiedEntry[],
  replacements: ReadonlyMap<number, ClassifiedEntry>,
  consumedUncats: readonly ClassifiedEntry[],
): RentProfile {
  const rents: ClassifiedEntry[] = [];
  entries.forEach((entry, index) => {
    const merged = replacements.get(index);
    const rent = merged ?? entry;
    if (isMonthlyRent(rent)) rents.push(rent);
  });
  const template = rents.find((row) => row.category !== '');
  const uncatMerchants = new Set(
    consumedUncats.map((row) => normalizeMerchant(row.merchant)).filter((name) => name !== ''),
  );
  const uncatAccounts = new Set(consumedUncats.map((row) => accountKey(row.account, row.accountEnding)));
  return {
    category: template?.category || '房租',
    parentCategory: template?.parentCategory || '住',
    medianAmount: median(rents.map((row) => row.amountCents)),
    medianDay: Math.round(median(rents.map((row) => dayOfMonth(row.day)))),
    monthsWithRent: new Set(rents.map((row) => monthKey(row.day))),
    rentMerchants: new Set(rents.map((row) => normalizeMerchant(row.merchant))),
    uncatMerchants,
    uncatAccounts,
  };
}

function mergeTwoLineMissingRent(
  entries: readonly ClassifiedEntry[],
  consumed: Set<number>,
  replacements: Map<number, ClassifiedEntry>,
  profile: RentProfile,
): void {
  for (let uIdx = 0; uIdx < entries.length; uIdx++) {
    const uncat = entries[uIdx];
    if (uncat === undefined || consumed.has(uIdx) || !isUncategorized(uncat)) continue;
    if (uncat.amountCents < MIN_MONTHLY_RENT_CENTS) continue;
    const month = monthKey(uncat.day);
    if (profile.monthsWithRent.has(month)) continue;
    const otherIdx = findBestSingle(
      entries,
      uIdx,
      consumed,
      (cand, row) => isNegativeOther(cand) && amountsClose(-cand.amountCents, row.amountCents, 0.1),
    );
    if (otherIdx < 0) continue;
    const other = entries[otherIdx];
    if (other === undefined) continue;
    const matchesTemplate =
      profile.medianAmount >= MIN_MONTHLY_RENT_CENTS && amountsClose(uncat.amountCents, profile.medianAmount, 0.2);
    const hasRentText = RENT_TEXT.test(other.merchant) || RENT_TEXT.test(uncat.merchant);
    if (!matchesTemplate && !hasRentText) continue;
    consumed.add(uIdx);
    consumed.add(otherIdx);
    profile.monthsWithRent.add(month);
    const norm = normalizeMerchant(uncat.merchant);
    if (norm !== '') profile.uncatMerchants.add(norm);
    profile.uncatAccounts.add(accountKey(uncat.account, uncat.accountEnding));
    replacements.set(uIdx, {
      ...uncat,
      category: profile.category,
      parentCategory: profile.parentCategory,
      rule: 'rent-bundle',
    });
  }
}

/** Whether the words of a payment's name stand in the name of a known rent ("Example Portal" in "Pay*example Portal B"). */
function isNamedLikeRent(merchant: string, profile: RentProfile): boolean {
  const name = normalizeMerchant(merchant);
  return name !== '' && [...profile.rentMerchants].some((known) => ` ${known} `.includes(` ${name} `));
}

function recoverStandaloneUncatRent(
  entries: readonly ClassifiedEntry[],
  consumed: Set<number>,
  replacements: Map<number, ClassifiedEntry>,
  profile: RentProfile,
): void {
  if (profile.medianAmount < MIN_MONTHLY_RENT_CENTS) return;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined || consumed.has(index) || !isUncategorized(entry) || entry.amountCents <= 0) continue;
    const month = monthKey(entry.day);
    if (profile.monthsWithRent.has(month)) continue;
    if (!amountsClose(entry.amountCents, profile.medianAmount, 0.15)) continue;
    const knownMerchant = profile.uncatMerchants.has(normalizeMerchant(entry.merchant));
    const usualDay = circularDayDiff(dayOfMonth(entry.day), profile.medianDay) <= DAY_OF_MONTH_TOLERANCE;
    const knownPayer =
      profile.uncatAccounts.has(accountKey(entry.account, entry.accountEnding)) ||
      isNamedLikeRent(entry.merchant, profile);
    if (!knownMerchant && !(usualDay && knownPayer)) continue;
    consumed.add(index);
    profile.monthsWithRent.add(month);
    replacements.set(index, {
      ...entry,
      category: profile.category,
      parentCategory: profile.parentCategory,
      rule: 'rent-bundle',
    });
  }
}

interface BundleState {
  readonly consumed: Set<number>;
  readonly replacements: Map<number, ClassifiedEntry>;
  readonly consumedUncats: ClassifiedEntry[];
}

function mergeThreeLineBundles(entries: readonly ClassifiedEntry[], state: BundleState): void {
  for (let index = 0; index < entries.length; index++) {
    const rent = entries[index];
    if (rent === undefined || state.consumed.has(index) || !isMonthlyRent(rent)) continue;
    const match = findBestTriple(entries, index, state.consumed);
    if (match === null) continue;
    const neg = entries[match.otherIndex];
    const uncat = entries[match.uncatIndex];
    if (neg === undefined || uncat === undefined) continue;
    state.consumed.add(index);
    state.consumed.add(match.otherIndex);
    state.consumed.add(match.uncatIndex);
    state.consumedUncats.push(uncat);
    state.replacements.set(index, {
      ...rent,
      amountCents: rent.amountCents + neg.amountCents + uncat.amountCents,
      category: rent.category || '房租',
      parentCategory: rent.parentCategory || '住',
      rule: 'rent-bundle',
    });
  }
}

function mergePartialRentRows(entries: readonly ClassifiedEntry[], state: BundleState): void {
  for (let index = 0; index < entries.length; index++) {
    const rent = entries[index];
    if (rent === undefined || state.consumed.has(index) || !isRentRow(rent)) continue;
    const otherIdx = findBestSingle(
      entries,
      index,
      state.consumed,
      (cand, row) =>
        isMonthlyRent(row) && isNegativeOther(cand) && amountsClose(-cand.amountCents, row.amountCents, 0.15),
    );
    if (otherIdx >= 0) {
      state.consumed.add(index);
      state.consumed.add(otherIdx);
      state.replacements.set(index, {
        ...rent,
        category: rent.category || '房租',
        parentCategory: rent.parentCategory || '住',
        rule: 'rent-bundle',
      });
      continue;
    }
    const uncatIdx = findBestSingle(
      entries,
      index,
      state.consumed,
      (cand, row) =>
        isMonthlyRent(row) && isUncategorized(cand) && amountsClose(cand.amountCents, row.amountCents, 0.1),
    );
    if (uncatIdx >= 0) {
      const uncat = entries[uncatIdx];
      if (uncat === undefined) continue;
      state.consumed.add(index);
      state.consumed.add(uncatIdx);
      state.consumedUncats.push(uncat);
      state.replacements.set(index, {
        ...rent,
        amountCents: uncat.amountCents,
        category: rent.category || '房租',
        parentCategory: rent.parentCategory || '住',
        rule: 'rent-bundle',
      });
      continue;
    }
    if (rent.category === '') {
      state.consumed.add(index);
      state.replacements.set(index, {
        ...rent,
        category: '房租',
        parentCategory: rent.parentCategory || '住',
        rule: 'rent-bundle',
      });
    }
  }
}

interface RentDupCandidate {
  readonly first: number;
  readonly second: number;
  readonly amountDiff: number;
  readonly dayDiff: number;
}

function crossAccountRentCandidate(
  rows: readonly ClassifiedEntry[],
  first: number,
  second: number,
): RentDupCandidate | null {
  const left = rows[first];
  const right = rows[second];
  if (left === undefined || right === undefined) return null;
  if (accountKey(left.account, left.accountEnding) === accountKey(right.account, right.accountEnding)) return null;
  const dayDiff = Math.abs(daysBetween(left.day, right.day));
  if (dayDiff > CROSS_ACCOUNT_DUP_DAYS) return null;
  const amountDiff = Math.abs(left.amountCents - right.amountCents);
  const limit = Math.round(Math.max(left.amountCents, right.amountCents) * CROSS_ACCOUNT_DUP_TOLERANCE);
  return amountDiff <= limit ? { first, second, amountDiff, dayDiff } : null;
}

function selectDuplicateRentIndices(
  rows: readonly ClassifiedEntry[],
  candidates: readonly RentDupCandidate[],
): Set<number> {
  const paired = new Set<number>();
  const duplicates = new Set<number>();
  for (const { first, second } of candidates) {
    if (paired.has(first) || paired.has(second)) continue;
    paired.add(first);
    paired.add(second);
    const left = rows[first];
    const right = rows[second];
    const keepSecond = left !== undefined && right !== undefined && left.category === '' && right.category !== '';
    duplicates.add(keepSecond ? first : second);
  }
  return duplicates;
}

/**
 * Pass 5: When both sides of a rent payment (e.g., card charge + checking debit) land as positive `Rent` rows on
 * different accounts within 5 days and ±2%, keep one as spending and neutralize the duplicate leg so rent never
 * double-counts. Two charges on the same account are never collapsed.
 */
function dedupeCrossAccountRent(rows: readonly ClassifiedEntry[]): ClassifiedEntry[] {
  const rentIndices = rows.flatMap((entry, index) => (isRentRow(entry) ? [index] : []));
  const candidates: RentDupCandidate[] = [];
  for (let a = 0; a < rentIndices.length; a++) {
    const first = rentIndices[a];
    if (first === undefined) continue;
    for (let b = a + 1; b < rentIndices.length; b++) {
      const second = rentIndices[b];
      if (second === undefined) continue;
      const candidate = crossAccountRentCandidate(rows, first, second);
      if (candidate !== null) candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => a.amountDiff - b.amountDiff || a.dayDiff - b.dayDiff || a.first - b.first);
  const duplicates = selectDuplicateRentIndices(rows, candidates);
  if (duplicates.size === 0) return [...rows];
  return rows.map((entry, index) =>
    duplicates.has(index)
      ? {
          ...entry,
          kind: TRANSFER,
          category: '',
          parentCategory: '',
          excluded: true,
          skipMove: true,
          rule: 'rent-bundle',
        }
      : entry,
  );
}

/** Merges same-month rent sub-lines (same-account or cross-account, 1-3 lines) into one net rent spending row. */
export function mergeRentBundles(entries: readonly ClassifiedEntry[]): ClassifiedEntry[] {
  const state: BundleState = { consumed: new Set<number>(), replacements: new Map(), consumedUncats: [] };

  // Pass 1: Full 3-line bundle (Rent + negative Other + uncategorized), same-account or cross-account.
  mergeThreeLineBundles(entries, state);
  // Pass 2: 2-line bundle missing 1 sub-line (Rent + negative Other, or Rent + duplicate uncategorized ACH).
  mergePartialRentRows(entries, state);

  const profile = buildRentProfile(entries, state.replacements, state.consumedUncats);
  // Pass 3: 2-line bundle missing the Rent category line (negative Other + uncategorized ACH).
  mergeTwoLineMissingRent(entries, state.consumed, state.replacements, profile);
  // Pass 4: 1-line month missing both Rent and Other (recurring uncategorized rent ACH matching established profile).
  recoverStandaloneUncatRent(entries, state.consumed, state.replacements, profile);

  const merged = entries.flatMap((entry, index) => {
    const replacement = state.replacements.get(index);
    if (replacement !== undefined) return [replacement];
    return state.consumed.has(index) ? [] : [entry];
  });
  return dedupeCrossAccountRent(merged);
}

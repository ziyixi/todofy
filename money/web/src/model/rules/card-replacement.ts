/**
 * Rule 3: Card replacement overlap deduplication.
 * When a card is replaced, the finance app can list the same transaction under both old and new card endings.
 * Deduplicates matching transactions across two endings of the same account name during an overlap window,
 * keeping the newer card's row.
 */
import { daysBetween, normalizeMerchant, type ClassifiedEntry } from './types.ts';

const MAX_DAY_DIFF = 1;
const OLD_CARD_TAIL_DAYS = 45;
const CARD_ACCOUNT_NAME = /\b(?:card|credit)\b|信用卡|卡$/i;

interface IndexedEntry {
  readonly index: number;
  readonly entry: ClassifiedEntry;
  readonly merchantKey: string;
}

function sameCharge(a: IndexedEntry, b: IndexedEntry): boolean {
  if (a.entry.kind !== b.entry.kind || a.entry.amountCents !== b.entry.amountCents) return false;
  if (a.entry.amountCents === 0 || a.entry.excluded || b.entry.excluded) return false;
  if (Math.abs(daysBetween(a.entry.day, b.entry.day)) > MAX_DAY_DIFF) return false;
  return a.merchantKey !== '' && a.merchantKey === b.merchantKey;
}

function matchPairs(older: readonly IndexedEntry[], newer: readonly IndexedEntry[]): [IndexedEntry, IndexedEntry][] {
  const usedNew = new Set<number>();
  const pairs: [IndexedEntry, IndexedEntry][] = [];
  for (const oldRow of older) {
    const match = newer.find((newRow) => !usedNew.has(newRow.index) && sameCharge(oldRow, newRow));
    if (match === undefined) continue;
    usedNew.add(match.index);
    pairs.push([oldRow, match]);
  }
  return pairs;
}

function isReplacementOverlap(
  account: string,
  isCreditAccount: boolean,
  older: readonly IndexedEntry[],
  pairs: readonly [IndexedEntry, IndexedEntry][],
): boolean {
  if (pairs.length === 0) return false;
  const isCard = isCreditAccount || CARD_ACCOUNT_NAME.test(account);
  if (!isCard && pairs.length < 2) return false;
  const lastMatchDay = pairs.reduce(
    (latest, [a, b]) => (a.entry.day > latest ? a.entry.day : b.entry.day > latest ? b.entry.day : latest),
    '',
  );
  const olderLastDay = older.reduce((latest, item) => (item.entry.day > latest ? item.entry.day : latest), '');
  const olderStopped = daysBetween(lastMatchDay, olderLastDay) <= OLD_CARD_TAIL_DAYS;
  const firstMatchDay = pairs.reduce((earliest, [a, b]) => {
    const earlier = a.entry.day < b.entry.day ? a.entry.day : b.entry.day;
    return earliest === '' || earlier < earliest ? earlier : earliest;
  }, '');
  const olderInWindow = older.filter(
    (item) => item.entry.day >= firstMatchDay && item.entry.day <= lastMatchDay,
  ).length;
  const overlapRatio = olderInWindow === 0 ? 0 : pairs.length / olderInWindow;
  return olderStopped || overlapRatio >= 0.5;
}

function orderByRecency(
  a: readonly IndexedEntry[],
  b: readonly IndexedEntry[],
  endingA: string,
  endingB: string,
): readonly [older: readonly IndexedEntry[], newer: readonly IndexedEntry[]] {
  const lastA = a.reduce((latest, item) => (item.entry.day > latest ? item.entry.day : latest), '');
  const lastB = b.reduce((latest, item) => (item.entry.day > latest ? item.entry.day : latest), '');
  if (lastA !== lastB) return lastA < lastB ? [a, b] : [b, a];
  return endingA < endingB ? [a, b] : [b, a];
}

/** Removes duplicate transactions reported under both old and new endings of the same card name. */
export function deduplicateCardReplacement(
  entries: readonly ClassifiedEntry[],
  creditAccounts: ReadonlySet<string> = new Set(),
): ClassifiedEntry[] {
  const byAccount = new Map<string, Map<string, IndexedEntry[]>>();
  entries.forEach((entry, index) => {
    if (entry.excluded || entry.accountEnding === '') return;
    const endings = byAccount.get(entry.account) ?? new Map<string, IndexedEntry[]>();
    const list = endings.get(entry.accountEnding) ?? [];
    list.push({ index, entry, merchantKey: normalizeMerchant(entry.merchant) });
    endings.set(entry.accountEnding, list);
    byAccount.set(entry.account, endings);
  });

  const dropped = new Set<number>();
  for (const [account, endings] of byAccount) {
    const groups = [...endings.entries()];
    if (groups.length < 2) continue;
    for (let left = 0; left < groups.length; left++) {
      for (let right = left + 1; right < groups.length; right++) {
        const [endingA, rowsA] = groups[left] ?? ['', []];
        const [endingB, rowsB] = groups[right] ?? ['', []];
        const [older, newer] = orderByRecency(rowsA, rowsB, endingA, endingB);
        const pairs = matchPairs(older, newer);
        if (!isReplacementOverlap(account, creditAccounts.has(account), older, pairs)) continue;
        for (const [oldRow] of pairs) dropped.add(oldRow.index);
      }
    }
  }
  return entries.filter((_, index) => !dropped.has(index));
}

/**
 * Rule 2: CD maturity payout split.
 * When a CD matures and pays out into a bank account, the source often records the whole payout as income, while the
 * CD account balance may remain positive for up to ~1 month before dropping to zero. Anchors on the proceeds arrival
 * date, matches the CD's positive balance before zeroing as principal (transfer), and counts only interest as income.
 * A payout of the last days is matched while the CD still shows its balance. Interest that the CD had rows for was
 * counted when it was paid.
 */
import { monthOf } from '../months.ts';
import {
  accountKey,
  daysBetween,
  deltaId,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  normalizeMerchant,
  steadyBalances,
  TRANSFER,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
} from './types.ts';

export const CD_NAME = /\bcd\b|certificate\s+of\s+deposit|定存/i;
const CD_PAYOUT_WORDS = /\bcd\b|certificate\s+of\s+deposit|matur(?:ity|ed)|time\s+deposit|定存|到期/i;
const NON_CD_INCOME_WORDS =
  /\b(?:payroll|salary|paycheck|wages?|bonus|tax\s*ref(?:und)?|irs|reimburs|dividend)\b|工资|薪资|薪水|奖金|退税|报销|分红/i;
const MAX_INTEREST_RATIO = 0.25;
/** Proceeds may arrive up to ~2 months before the CD balance aggregator finally zeroes the closed CD. */
const MAX_ZERO_LAG_DAYS = 65;
/** Proceeds may also settle up to 14 days after the CD balance zeroes. */
const AFTER_DAYS = 14;
const CLOSED_STALE_DAYS = 3;
const RECURRING_AMOUNT_TOLERANCE = 0.25;
const ACCRUED_PAYOUT_SLACK = 1.05;
/** While the CD still shows its balance, a deposit without a word about it may be at most this much more a year. */
const OPEN_MAX_YIELD = 0.08;
const OPEN_YIELD_SLACK = 0.002;
/** A transfer without a word about the CD is its payout only when it closed within so many days of it. */
const PLAIN_TRANSFER_DAYS = 5;
const OPEN_PENALTY = 5_000;

interface ClosedCd {
  readonly key: string;
  readonly kind: BalanceKind;
  readonly displayName: string;
  readonly anchorDay: string;
  readonly fromDay: string | null;
  readonly openedDay: string | null;
  readonly points: readonly BalancePoint[];
  readonly lastPositiveCents: number;
  /** The newest balances still show it: it may have matured in the last days, or not yet. */
  readonly open: boolean;
  /** Its interest has rows of its own, so only what came after the last balance is new. */
  readonly paysInterest: boolean;
}

function collectAccountClosedCds(
  points: readonly BalancePoint[],
  latestAll: string,
  displayName: (account: string, ending: string) => string,
  payers: ReadonlySet<string>,
): ClosedCd[] {
  const first = points[0];
  if (first === undefined || points.some((point) => LIABILITY_KINDS.has(point.kind))) return [];
  if (!points.some((point) => point.kind === 'cd') && !CD_NAME.test(first.account)) return [];
  const key = accountKey(first.account, first.accountEnding);
  const paysInterest = payers.has(key);
  const closed: ClosedCd[] = [];
  let streak: BalancePoint[] = first.balanceCents > 0 ? [first] : [];
  let openedDay: string | null = null;

  for (let index = 1; index < points.length; index++) {
    const prev = points[index - 1];
    const curr = points[index];
    if (prev === undefined || curr === undefined) continue;
    if (prev.balanceCents === 0 && curr.balanceCents > 0) {
      openedDay = curr.day;
      streak = [curr];
    } else if (curr.balanceCents > 0) {
      streak.push(curr);
    } else if (prev.balanceCents > 0 && curr.balanceCents === 0) {
      closed.push({
        key,
        kind: curr.kind,
        displayName: displayName(curr.account, curr.accountEnding),
        anchorDay: curr.day,
        fromDay: prev.day,
        openedDay,
        points: streak,
        lastPositiveCents: prev.balanceCents,
        open: false,
        paysInterest,
      });
      streak = [];
      openedDay = null;
    }
  }

  const last = points.at(-1);
  if (last !== undefined && last.balanceCents > 0) {
    closed.push({
      key,
      kind: last.kind,
      displayName: displayName(last.account, last.accountEnding),
      anchorDay: last.day,
      fromDay: null,
      openedDay,
      points: streak,
      lastPositiveCents: last.balanceCents,
      open: daysBetween(last.day, latestAll) < CLOSED_STALE_DAYS,
      paysInterest,
    });
  }
  return closed;
}

function findClosedCds(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
): ClosedCd[] {
  const latestAll = balances.reduce((latest, point) => (point.day > latest ? point.day : latest), '');
  const payers = new Set(
    entries
      .filter((entry) => !entry.excluded && entry.kind === INCOME && entry.amountCents < 0)
      .map((entry) => accountKey(entry.account, entry.accountEnding)),
  );
  const closed: ClosedCd[] = [];
  for (const rawPoints of groupBalances(balances).values())
    closed.push(...collectAccountClosedCds(steadyBalances(rawPoints), latestAll, displayName, payers));
  return closed;
}

function principalAtArrival(cd: ClosedCd, arrivalDay: string): number {
  let latest: BalancePoint | undefined;
  for (const point of cd.points) {
    if (point.day <= arrivalDay) latest = point;
    else break;
  }
  return latest?.balanceCents ?? cd.lastPositiveCents;
}

/**
 * Resolves the CD's principal for a payout. When a CD accrues interest into its balance before closing
 * (`openingPrincipal < lastPositiveCents`) and the payout matches that accrued balance, uses the opening balance as
 * principal so the earned interest is preserved instead of collapsing to zero.
 */
function resolvePrincipalCents(cd: ClosedCd, arrivalDay: string, payout: number): number | null {
  const openingPrincipal = cd.points[0]?.balanceCents ?? 0;
  if (
    !cd.paysInterest &&
    openingPrincipal > 0 &&
    openingPrincipal < cd.lastPositiveCents &&
    payout >= openingPrincipal &&
    payout <= Math.round(cd.lastPositiveCents * ACCRUED_PAYOUT_SLACK) &&
    payout <= Math.round(openingPrincipal * (1 + MAX_INTEREST_RATIO))
  ) {
    return openingPrincipal;
  }
  const arrivalPrincipal = principalAtArrival(cd, arrivalDay);
  if (
    arrivalPrincipal > 0 &&
    payout >= arrivalPrincipal &&
    payout <= Math.round(arrivalPrincipal * (1 + MAX_INTEREST_RATIO))
  ) {
    return arrivalPrincipal;
  }
  return null;
}

interface IncomeSample {
  readonly month: number;
  readonly amountCents: number;
}

function incomeByMerchant(entries: readonly ClassifiedEntry[]): Map<string, IncomeSample[]> {
  const byMerchant = new Map<string, IncomeSample[]>();
  for (const entry of entries) {
    if (entry.excluded || entry.kind !== INCOME || entry.amountCents >= 0) continue;
    const key = normalizeMerchant(entry.merchant);
    if (key === '') continue;
    const list = byMerchant.get(key) ?? [];
    list.push({ month: monthOf(entry.day), amountCents: -entry.amountCents });
    byMerchant.set(key, list);
  }
  return byMerchant;
}

function isRecurringSimilarIncome(
  entry: ClassifiedEntry,
  byMerchant: ReadonlyMap<string, readonly IncomeSample[]>,
): boolean {
  const samples = byMerchant.get(normalizeMerchant(entry.merchant));
  if (samples === undefined || samples.length < 2) return false;
  const payout = -entry.amountCents;
  const months = new Set<number>();
  for (const sample of samples) {
    const limit = Math.round(Math.max(sample.amountCents, payout) * RECURRING_AMOUNT_TOLERANCE);
    if (Math.abs(sample.amountCents - payout) <= limit) months.add(sample.month);
  }
  return months.size >= 2;
}

interface CdCandidate {
  readonly entryIndex: number;
  readonly cdIndex: number;
  readonly principalCents: number;
  readonly score: number;
}

function allowsNonKeywordMatch(
  entry: ClassifiedEntry,
  byMerchant: ReadonlyMap<string, readonly IncomeSample[]>,
): boolean {
  if (
    NON_CD_INCOME_WORDS.test(entry.merchant) ||
    NON_CD_INCOME_WORDS.test(entry.category) ||
    NON_CD_INCOME_WORDS.test(entry.parentCategory)
  )
    return false;
  return !isRecurringSimilarIncome(entry, byMerchant);
}

/** Whether what a deposit is above the principal is interest that the CD may have earned since it was opened. */
function isPlausibleYield(cd: ClosedCd, entry: ClassifiedEntry, principalCents: number): boolean {
  // A CD that the ledger knew from its first day on may be older; none runs longer than five years.
  const days = cd.openedDay === null ? 365 : daysBetween(cd.openedDay, entry.day);
  return -entry.amountCents <= principalCents * (1 + OPEN_YIELD_SLACK + (OPEN_MAX_YIELD * days) / 365);
}

/** Whether a deposit that says nothing of a CD may be its payout: a transfer only right when the CD closed. */
function fitsWithoutWords(cd: ClosedCd, entry: ClassifiedEntry, principalCents: number): boolean {
  const isTransfer = entry.kind === TRANSFER;
  if (isTransfer && (cd.fromDay === null || Math.abs(daysBetween(entry.day, cd.anchorDay)) > PLAIN_TRANSFER_DAYS))
    return false;
  return !(cd.open || isTransfer) || isPlausibleYield(cd, entry, principalCents);
}

function candidateFor(
  entry: ClassifiedEntry,
  entryIndex: number,
  cd: ClosedCd,
  cdIndex: number,
  byMerchant: ReadonlyMap<string, readonly IncomeSample[]>,
): CdCandidate | null {
  if (entry.excluded || entry.amountCents >= 0) return null;
  if (entry.kind !== INCOME && entry.kind !== TRANSFER) return null;
  if (accountKey(entry.account, entry.accountEnding) === cd.key) return null;
  if (cd.openedDay !== null && entry.day < cd.openedDay) return null;
  const lag = daysBetween(entry.day, cd.anchorDay);
  if (lag < -AFTER_DAYS || lag > MAX_ZERO_LAG_DAYS) return null;
  const principalCents = resolvePrincipalCents(cd, entry.day, -entry.amountCents);
  if (principalCents === null) return null;
  const hasCdWords = CD_PAYOUT_WORDS.test(entry.merchant) || CD_PAYOUT_WORDS.test(entry.category);
  if (!hasCdWords && !(allowsNonKeywordMatch(entry, byMerchant) && fitsWithoutWords(cd, entry, principalCents)))
    return null;
  const penalty = (hasCdWords ? 0 : 10_000) + (cd.open ? OPEN_PENALTY : 0);
  return { entryIndex, cdIndex, principalCents, score: penalty + Math.abs(lag) * 10 };
}

function selectMatches(
  entries: readonly ClassifiedEntry[],
  closed: readonly ClosedCd[],
): Map<number, { readonly cd: ClosedCd; readonly principalCents: number }> {
  const byMerchant = incomeByMerchant(entries);
  const candidates: CdCandidate[] = [];
  entries.forEach((entry, entryIndex) => {
    closed.forEach((cd, cdIndex) => {
      const candidate = candidateFor(entry, entryIndex, cd, cdIndex, byMerchant);
      if (candidate !== null) candidates.push(candidate);
    });
  });
  candidates.sort((a, b) => a.score - b.score || a.entryIndex - b.entryIndex);
  const matchedEntries = new Map<number, { readonly cd: ClosedCd; readonly principalCents: number }>();
  const usedCds = new Set<number>();
  for (const { entryIndex, cdIndex, principalCents } of candidates) {
    if (matchedEntries.has(entryIndex) || usedCds.has(cdIndex)) continue;
    const cd = closed[cdIndex];
    if (cd === undefined) continue;
    usedCds.add(cdIndex);
    matchedEntries.set(entryIndex, { cd, principalCents });
  }
  return matchedEntries;
}

export interface CdMaturityResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

/** Splits CD maturity payouts into principal transfer (from the closed CD) and interest income on arrival date. */
export function splitCdMaturity(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
): CdMaturityResult {
  const closed = findClosedCds(entries, balances, displayName);
  const explainedDeltas = new Set<string>();
  if (closed.length === 0) return { entries: [...entries], explainedDeltas };
  const matches = selectMatches(entries, closed);

  const next = entries.flatMap((entry, index) => {
    const match = matches.get(index);
    if (match === undefined) return [entry];
    const { cd, principalCents } = match;
    if (cd.fromDay !== null)
      explainedDeltas.add(deltaId({ key: cd.key, kind: cd.kind, fromDay: cd.fromDay, toDay: cd.anchorDay }));
    const interest = -entry.amountCents - principalCents;
    const principalRow: ClassifiedEntry = {
      ...entry,
      amountCents: -principalCents,
      kind: TRANSFER,
      category: '',
      parentCategory: '',
      place: cd.displayName,
      savingsKind: 'savings',
      rule: 'cd-maturity',
    };
    if (interest <= 0) return [principalRow];
    const interestRow: ClassifiedEntry = {
      ...entry,
      merchant: `${entry.merchant}（定存利息）`,
      amountCents: -interest,
      kind: INCOME,
      category: '利息',
      parentCategory: '利息',
      sourceKind: 'interest',
      rule: 'cd-maturity',
    };
    return [principalRow, interestRow];
  });
  return { entries: next, explainedDeltas };
}

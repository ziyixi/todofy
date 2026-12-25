/**
 * Rule 9: Treasury / bond account interest estimation (`估算`).
 * For treasury, bond, or steady low-volatility fixed-income accounts whose daily balances grow smoothly from accrued
 * interest without raw interest transactions, estimates monthly interest as `balance_growth - net_transfers_in_out`
 * and flags each derived row `estimated: true` under category `利息` (`sourceKind: 'interest'`).
 */
import {
  accountKey,
  daysBetween,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  steadyBalances,
  TRANSFER,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
} from './types.ts';

const TREASURY_ACCOUNT_NAME =
  /\b(?:treasury|t-?bills?|t-?notes?|t-?bonds?|tbills?|i-?bonds?|bonds?|fixed\s+income|treasury[_\s-]*direct)\b|国债|美债|债基|债券/i;
const TREASURY_SECURITY = /^(?:SGOV|BIL|SHV|USFR|TFLO|VBIL|VGSH|SHY|IEF|TLT|91279\w*|91282\w*|TBILL|T-BILL)$/i;
const INTEREST_WORDS = /\b(?:interest|dividend|yield|coupon|distribution)\b|利息|分红|派息|收益/i;
const STEADY_YIELD_KINDS = new Set<BalanceKind>(['investment', 'other', 'savings']);
const MIN_MONTH_SPAN_DAYS = 7;
const MIN_INTEREST_CENTS = 100;
/** Cap estimated monthly interest at 3% of balance (~36% APR) so unlinked deposits are never miscounted as interest. */
const MAX_MONTHLY_YIELD_RATIO = 0.03;
const MAX_MONTHLY_INTEREST_FLOOR = 50_000;
const LEG_DEDUP_DAYS = 5;
const PROFILE_MIN_SPAN_DAYS = 45;
const PROFILE_MIN_POINTS = 30;
const PROFILE_MIN_BALANCE_CENTS = 100_000;
const PROFILE_MAX_STEP_GAP_DAYS = 10;
const PROFILE_MIN_NONZERO_STEPS = 5;
const PROFILE_MIN_POSITIVE_SHARE = 0.9;
const PROFILE_MAX_DAILY_DROP_RATIO = 0.0025;
const PROFILE_MIN_APR = 0.01;
const PROFILE_MAX_APR = 0.075;
const TRANSFER_STEP_LAG_DAYS = 3;
const TRANSFER_STEP_TOLERANCE = 0.05;
const TRANSFER_STEP_FLOOR_CENTS = 5_000;

interface TransferEvent {
  readonly day: string;
  readonly inflowCents: number;
}

function treasuryHoldingAccounts(holdings: readonly HoldingPoint[]): Set<string> {
  const byAccount = new Map<string, { total: number; treasury: number }>();
  for (const point of holdings) {
    if (point.unitsMicros <= 0) continue;
    const key = accountKey(point.account, point.accountEnding);
    const counts = byAccount.get(key) ?? { total: 0, treasury: 0 };
    counts.total += 1;
    if (TREASURY_SECURITY.test(point.security.trim())) counts.treasury += 1;
    byAccount.set(key, counts);
  }
  const matched = new Set<string>();
  for (const [key, counts] of byAccount) {
    if (counts.total > 0 && counts.treasury === counts.total) matched.add(key);
  }
  return matched;
}

function hasRawInterestInSpan(
  entries: readonly ClassifiedEntry[],
  acctKey: string,
  fromDay: string,
  toDay: string,
): boolean {
  return entries.some(
    (entry) =>
      !entry.excluded &&
      entry.synthetic !== true &&
      entry.estimated !== true &&
      entry.kind === INCOME &&
      entry.amountCents < 0 &&
      accountKey(entry.account, entry.accountEnding) === acctKey &&
      entry.day > fromDay &&
      entry.day <= toDay &&
      (INTEREST_WORDS.test(entry.category) ||
        INTEREST_WORDS.test(entry.parentCategory) ||
        INTEREST_WORDS.test(entry.merchant)),
  );
}

/**
 * Deduplicated transfer events into (positive) or out of (negative) one account during `(fromDay, toDay]`.
 * Deduplicates opposite legs across accounts so a two-sided transfer is counted once.
 */
function collectTransferEvents(
  entries: readonly ClassifiedEntry[],
  acctKey: string,
  displayName: string,
  fromDay: string,
  toDay: string,
): TransferEvent[] {
  const ownLegs: TransferEvent[] = [];
  const otherLegs: TransferEvent[] = [];

  for (const entry of entries) {
    if (entry.excluded || entry.skipMove === true || entry.kind !== TRANSFER) continue;
    if (entry.day <= fromDay || entry.day > toDay) continue;
    if (accountKey(entry.account, entry.accountEnding) === acctKey) {
      ownLegs.push({ day: entry.day, inflowCents: -entry.amountCents });
    } else if (entry.place === displayName) {
      otherLegs.push({ day: entry.day, inflowCents: entry.amountCents });
    }
  }

  const events = [...ownLegs];
  const usedOwn = new Set<number>();
  for (const other of otherLegs) {
    const duplicate = ownLegs.findIndex(
      (own, index) =>
        !usedOwn.has(index) &&
        own.inflowCents === other.inflowCents &&
        Math.abs(daysBetween(own.day, other.day)) <= LEG_DEDUP_DAYS,
    );
    if (duplicate >= 0) usedOwn.add(duplicate);
    else events.push(other);
  }
  return events;
}

function netTransfersInSpan(
  entries: readonly ClassifiedEntry[],
  acctKey: string,
  displayName: string,
  fromDay: string,
  toDay: string,
): number {
  return collectTransferEvents(entries, acctKey, displayName, fromDay, toDay).reduce(
    (sum, event) => sum + event.inflowCents,
    0,
  );
}

function isMatchedTransferStep(prev: BalancePoint, curr: BalancePoint, events: readonly TransferEvent[]): boolean {
  const delta = curr.balanceCents - prev.balanceCents;
  for (const event of events) {
    const lag = Math.abs(daysBetween(event.day, curr.day));
    if (lag > LEG_DEDUP_DAYS) continue;
    const sameSign = (delta > 0 && event.inflowCents > 0) || (delta < 0 && event.inflowCents < 0);
    if (!sameSign) continue;
    const tolerance = Math.max(
      TRANSFER_STEP_FLOOR_CENTS,
      Math.round(Math.max(Math.abs(delta), Math.abs(event.inflowCents)) * TRANSFER_STEP_TOLERANCE),
    );
    if (lag <= TRANSFER_STEP_LAG_DAYS && Math.abs(delta - event.inflowCents) <= tolerance) return true;
    if (Math.abs(delta) >= Math.round(prev.balanceCents * TRANSFER_STEP_TOLERANCE)) return true;
  }
  return false;
}

function steadyStepStats(
  points: readonly BalancePoint[],
  events: readonly TransferEvent[],
): { readonly nonZero: number; readonly positive: number; readonly maxDropRatio: number } {
  let nonZero = 0;
  let positive = 0;
  let maxDropRatio = 0;

  for (let index = 1; index < points.length; index++) {
    const prev = points[index - 1];
    const curr = points[index];
    if (prev === undefined || curr === undefined) continue;
    if (prev.balanceCents <= 0 || curr.balanceCents <= 0) continue;
    if (daysBetween(prev.day, curr.day) > PROFILE_MAX_STEP_GAP_DAYS) continue;
    const delta = curr.balanceCents - prev.balanceCents;
    if (delta === 0 || isMatchedTransferStep(prev, curr, events)) continue;
    nonZero += 1;
    if (delta > 0) positive += 1;
    else maxDropRatio = Math.max(maxDropRatio, -delta / prev.balanceCents);
  }
  return { nonZero, positive, maxDropRatio };
}

/**
 * Strict balance-profile fallback for unnamed brokerage/investment accounts holding short-term Treasuries or
 * money-market instruments when daily holdings are not yet populated: requires >=45d span, >=30 points, zero raw
 * interest rows, >=90% positive non-transfer daily moves, max daily drop <0.25%, and annualized yield in 1.0%–7.5%.
 */
function isSteadyYieldAccount(
  points: readonly BalancePoint[],
  entries: readonly ClassifiedEntry[],
  acctKey: string,
  name: string,
): boolean {
  const first = points[0];
  const latest = points.at(-1);
  if (first === undefined || latest === undefined || !STEADY_YIELD_KINDS.has(latest.kind)) return false;
  if (points.length < PROFILE_MIN_POINTS) return false;
  const spanDays = daysBetween(first.day, latest.day);
  if (spanDays < PROFILE_MIN_SPAN_DAYS) return false;
  if (first.balanceCents < PROFILE_MIN_BALANCE_CENTS || latest.balanceCents < PROFILE_MIN_BALANCE_CENTS) return false;
  if (hasRawInterestInSpan(entries, acctKey, '', latest.day)) return false;

  const events = collectTransferEvents(entries, acctKey, name, first.day, latest.day);
  const stats = steadyStepStats(points, events);
  if (stats.nonZero < PROFILE_MIN_NONZERO_STEPS) return false;
  if (stats.positive / stats.nonZero < PROFILE_MIN_POSITIVE_SHARE) return false;
  if (stats.maxDropRatio >= PROFILE_MAX_DAILY_DROP_RATIO) return false;

  const totalTransfers = events.reduce((sum, event) => sum + event.inflowCents, 0);
  const netYield = latest.balanceCents - first.balanceCents - totalTransfers;
  const avgBalance = points.reduce((sum, point) => sum + point.balanceCents, 0) / points.length;
  if (avgBalance <= 0 || netYield <= 0) return false;
  const annualized = (netYield / avgBalance) * (365 / spanDays);
  return annualized >= PROFILE_MIN_APR && annualized <= PROFILE_MAX_APR;
}

function isTreasuryAccount(
  points: readonly BalancePoint[],
  treasuryByHoldings: ReadonlySet<string>,
  entries: readonly ClassifiedEntry[],
  acctKey: string,
  name: string,
): boolean {
  const latest = points.at(-1);
  if (latest === undefined || LIABILITY_KINDS.has(latest.kind) || latest.kind === 'cd') return false;
  if (TREASURY_ACCOUNT_NAME.test(latest.account)) return true;
  if (treasuryByHoldings.has(acctKey)) return true;
  return isSteadyYieldAccount(points, entries, acctKey, name);
}

function monthlyAnchors(
  points: readonly BalancePoint[],
): { readonly start: BalancePoint; readonly end: BalancePoint }[] {
  const byMonth = new Map<string, BalancePoint[]>();
  for (const point of points) {
    const month = point.day.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), point]);
  }
  const months = [...byMonth.keys()].sort();
  const spans: { readonly start: BalancePoint; readonly end: BalancePoint }[] = [];
  let prevEnd: BalancePoint | undefined;

  for (const month of months) {
    const list = byMonth.get(month) ?? [];
    const first = list[0];
    const last = list.at(-1);
    if (first === undefined || last === undefined) continue;
    const anchor = prevEnd ?? first;
    if (anchor.day < last.day && daysBetween(anchor.day, last.day) >= MIN_MONTH_SPAN_DAYS) {
      spans.push({ start: anchor, end: last });
    }
    prevEnd = last;
  }
  return spans;
}

/** Estimates monthly interest for Treasury / bond / steady-yield accounts as `balance_growth - net_transfers_in_out`. */
export function estimateTreasuryInterest(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  holdings: readonly HoldingPoint[],
  displayName: (account: string, ending: string) => string,
): ClassifiedEntry[] {
  const treasuryByHoldings = treasuryHoldingAccounts(holdings);
  const added: ClassifiedEntry[] = [];

  for (const rawPoints of groupBalances(balances).values()) {
    const points = steadyBalances(rawPoints);
    const latest = points.at(-1);
    if (latest === undefined) continue;
    const acctKey = accountKey(latest.account, latest.accountEnding);
    const name = displayName(latest.account, latest.accountEnding);
    if (!isTreasuryAccount(points, treasuryByHoldings, entries, acctKey, name)) continue;

    for (const { start, end } of monthlyAnchors(points)) {
      if (hasRawInterestInSpan(entries, acctKey, start.day, end.day)) continue;
      const balanceGrowth = end.balanceCents - start.balanceCents;
      const netTransfers = netTransfersInSpan(entries, acctKey, name, start.day, end.day);
      const interest = balanceGrowth - netTransfers;
      const peak = Math.max(start.balanceCents, end.balanceCents, 0);
      const maxReasonable = Math.max(MAX_MONTHLY_INTEREST_FLOOR, Math.round(peak * MAX_MONTHLY_YIELD_RATIO));
      if (interest < MIN_INTEREST_CENTS || interest > maxReasonable) continue;
      added.push({
        day: end.day,
        merchant: `${name}利息（估算）`,
        amountCents: -interest,
        kind: INCOME,
        category: '利息',
        parentCategory: '利息',
        account: latest.account,
        accountEnding: latest.accountEnding,
        excluded: false,
        estimated: true,
        synthetic: true,
        sourceKind: 'interest',
        savingsKind: 'savings',
        place: name,
        rule: 'treasury-interest',
      });
    }
  }

  return [...entries, ...added];
}

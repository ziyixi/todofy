/**
 * Rule 9: Treasury / bond account interest estimation (`估算`).
 * For treasury or bond accounts whose daily balances grow smoothly from accrued interest without raw interest
 * transactions, estimates monthly interest as `balance_growth - net_transfers_in_out` and flags each derived row
 * `estimated: true` under category `利息` (`sourceKind: 'interest'`).
 */
import {
  accountKey,
  daysBetween,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  steadyBalances,
  TRANSFER,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
} from './types.ts';

const TREASURY_ACCOUNT_NAME =
  /\b(?:treasury|t-?bill|t-?note|t-?bond|tbill|i-?bond|bonds?|fixed\s+income|treasury\s*direct)\b|国债|美债|债基|债券/i;
const TREASURY_SECURITY = /^(?:SGOV|BIL|SHV|USFR|TFLO|VBIL|VGSH|SHY|IEF|TLT|91279\w*|91282\w*|TBILL|T-BILL)$/i;
const INTEREST_WORDS = /\b(?:interest|dividend|yield|coupon|distribution)\b|利息|分红|派息|收益/i;
const MIN_MONTH_SPAN_DAYS = 7;
const MIN_INTEREST_CENTS = 100;
/** Cap estimated monthly interest at 3% of balance (~36% APR) so unlinked deposits are never miscounted as interest. */
const MAX_MONTHLY_YIELD_RATIO = 0.03;
const MAX_MONTHLY_INTEREST_FLOOR = 50_000;
const LEG_DEDUP_DAYS = 5;

function treasuryHoldingAccounts(holdings: readonly HoldingPoint[]): Set<string> {
  const byAccount = new Map<string, { total: number; treasury: number }>();
  for (const point of holdings) {
    if (point.quantityMicros <= 0) continue;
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

function isTreasuryAccount(points: readonly BalancePoint[], treasuryByHoldings: ReadonlySet<string>): boolean {
  const latest = points.at(-1);
  if (latest === undefined || LIABILITY_KINDS.has(latest.kind) || latest.kind === 'cd') return false;
  if (TREASURY_ACCOUNT_NAME.test(latest.account)) return true;
  return treasuryByHoldings.has(accountKey(latest.account, latest.accountEnding));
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
 * Net transfers into (positive) or out of (negative) one Treasury account during `(fromDay, toDay]`.
 * Deduplicates opposite legs across accounts so a two-sided transfer is counted once.
 */
function netTransfersInSpan(
  entries: readonly ClassifiedEntry[],
  acctKey: string,
  displayName: string,
  fromDay: string,
  toDay: string,
): number {
  const ownLegs: { readonly day: string; readonly inflowCents: number }[] = [];
  const otherLegs: { readonly day: string; readonly inflowCents: number }[] = [];

  for (const entry of entries) {
    if (entry.excluded || entry.skipMove === true || entry.kind !== TRANSFER) continue;
    if (entry.day <= fromDay || entry.day > toDay) continue;
    if (accountKey(entry.account, entry.accountEnding) === acctKey) {
      ownLegs.push({ day: entry.day, inflowCents: -entry.amountCents });
    } else if (entry.place === displayName) {
      otherLegs.push({ day: entry.day, inflowCents: entry.amountCents });
    }
  }

  let total = ownLegs.reduce((sum, leg) => sum + leg.inflowCents, 0);
  const usedOwn = new Set<number>();
  for (const other of otherLegs) {
    const duplicate = ownLegs.findIndex(
      (own, index) =>
        !usedOwn.has(index) &&
        own.inflowCents === other.inflowCents &&
        Math.abs(daysBetween(own.day, other.day)) <= LEG_DEDUP_DAYS,
    );
    if (duplicate >= 0) usedOwn.add(duplicate);
    else total += other.inflowCents;
  }
  return total;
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

/** Estimates monthly interest for Treasury / bond accounts as `balance_growth - net_transfers_in_out`. */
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
    if (!isTreasuryAccount(points, treasuryByHoldings)) continue;
    const latest = points.at(-1);
    if (latest === undefined) continue;
    const acctKey = accountKey(latest.account, latest.accountEnding);
    const name = displayName(latest.account, latest.accountEnding);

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

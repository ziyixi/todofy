/**
 * Rule 9: Treasury / bond account interest estimation (`估算`).
 * Treasury bills have no interest rows: the balance of their account grows a little every day. With the transfers taken
 * off, what is left (the growth) must rise slowly and steadily. Each month's rise becomes one row under `利息`
 * (`sourceKind: 'interest'`, `estimated: true`).
 * - An account counts as one by its name, by its holdings (Treasury bills and cash alone), or by its growth when it has
 *   no interest rows. Interest and dividends that it has rows for are taken off.
 * - A bill that matures while the next one settles shows twice, or not at all, for some days, and a transfer may show
 *   days before or after the bank dates it: the growth leaves its line and comes back to it. Those days are left out.
 * - A step too large for interest is a transfer that nobody matched. It is left out too.
 */
import { CD_NAME } from './cd-maturity.ts';
import {
  accountKey,
  CASH_FUND,
  daysBetween,
  groupBalances,
  holdingValueCents,
  INCOME,
  LIABILITY_KINDS,
  TRANSFER,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
} from './types.ts';

const TREASURY_ACCOUNT_NAME =
  /\b(?:treasury|t-?bills?|t-?notes?|t-?bonds?|tbills?|i-?bonds?|bonds?|fixed\s+income|treasury[_\s-]*direct)\b|国债|美债|债基|债券/i;
/** Bills and funds of bills. Notes, bonds and their funds move with the market: their account must show steady growth. */
const TREASURY_BILL = /^(?:SGOV|BIL|SHV|USFR|TFLO|VBIL|91279\w*|TBILL|T-BILL)$/i;
const INTEREST_WORDS = /\b(?:interest|dividend|yield|coupon|distribution)\b|利息|分红|派息|收益/i;
const NO_YIELD_KINDS = new Set<BalanceKind>(['cd', 'retirement_401k', 'roth_ira', 'stock_plan']);
const STEADY_YIELD_KINDS = new Set<BalanceKind>(['investment', 'other', 'savings']);
/** The part of an account's holdings, cash funds aside, that must be Treasuries. */
const MIN_TREASURY_SHARE = 0.9;
const MIN_MONTH_SPAN_DAYS = 7;
const MIN_INTEREST_CENTS = 100;
/** The most that interest adds to a balance a day, a weekend's three days in one step. */
const MAX_DAILY_YIELD = 0.0005;
const LEAST_STEP_DAYS = 3;
const MIN_STEP_CENTS = 500;
/** The growth is off its line when it is further from it than this, and back on it within so many days. */
const AWAY_RATIO = 0.002;
const AWAY_FLOOR_CENTS = 2_000;
const AWAY_DAYS = 8;
const LEG_DEDUP_DAYS = 5;
const PROFILE_MIN_SPAN_DAYS = 45;
const PROFILE_MIN_POINTS = 30;
const PROFILE_MIN_BALANCE_CENTS = 100_000;
const PROFILE_MIN_NONZERO_STEPS = 5;
const PROFILE_MIN_POSITIVE_SHARE = 0.9;
const PROFILE_MAX_DAILY_DROP_RATIO = 0.0025;
const PROFILE_MIN_APR = 0.01;
const PROFILE_MAX_APR = 0.075;
/** The steps of a steady account that are too large for interest: transfers that the ledger does not explain. */
const PROFILE_MAX_ODD_SHARE = 0.1;

interface TransferEvent {
  readonly day: string;
  readonly inflowCents: number;
}

/** The accounts whose newest holdings are Treasuries and cash. */
function treasuryHoldingAccounts(holdings: readonly HoldingPoint[]): Set<string> {
  const newest = new Map<string, HoldingPoint[]>();
  for (const point of holdings) {
    if (point.unitsMicros <= 0 || CASH_FUND.test(point.security)) continue;
    const key = accountKey(point.account, point.accountEnding);
    const own = newest.get(key) ?? [];
    const day = own[0]?.day ?? '';
    if (point.day > day) newest.set(key, [point]);
    else if (point.day === day) own.push(point);
  }
  const valueOf = (points: readonly HoldingPoint[]): number =>
    points.reduce((sum, point) => sum + holdingValueCents(point.unitsMicros, point.priceMicros), 0);
  return new Set(
    [...newest]
      .filter(([, points]) => {
        const treasuries = points.filter(({ security }) => TREASURY_BILL.test(security.trim()));
        return treasuries.length > 0 && valueOf(treasuries) >= valueOf(points) * MIN_TREASURY_SHARE;
      })
      .map(([key]) => key),
  );
}

/** The interest and dividends that the account has rows for. */
function interestRowsOf(entries: readonly ClassifiedEntry[], acctKey: string): ClassifiedEntry[] {
  return entries.filter(
    (entry) =>
      !entry.excluded &&
      entry.synthetic !== true &&
      entry.estimated !== true &&
      entry.kind === INCOME &&
      entry.amountCents < 0 &&
      accountKey(entry.account, entry.accountEnding) === acctKey &&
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

/** A day's balance less all that was put in up to then. */
interface Growth {
  readonly day: string;
  readonly balanceCents: number;
  readonly cents: number;
}

function growthOf(points: readonly BalancePoint[], events: readonly TransferEvent[]): Growth[] {
  const all = points
    .filter(({ balanceCents }) => balanceCents > 0)
    .map(({ day, balanceCents }) => {
      const put = events.reduce((sum, event) => (event.day <= day ? sum + event.inflowCents : sum), 0);
      return { day, balanceCents, cents: balanceCents - put };
    });
  return all.filter((point, index) => !isAway(all, index, point));
}

/** Whether the growth is off its line on a day: apart from it both before and after, while those two agree. */
function isAway(all: readonly Growth[], index: number, point: Growth): boolean {
  const near = (other: Growth): boolean => Math.abs(daysBetween(other.day, point.day)) <= AWAY_DAYS;
  const least = Math.max(AWAY_FLOOR_CENTS, point.balanceCents * AWAY_RATIO);
  const isApart = (other: Growth): boolean => Math.abs(other.cents - point.cents) > least;
  const before = all.slice(Math.max(0, index - AWAY_DAYS), index).filter((other) => near(other) && isApart(other));
  const after = all.slice(index + 1, index + 1 + AWAY_DAYS).filter((other) => near(other) && isApart(other));
  return before.some((from) => after.some((to) => Math.abs(from.cents - to.cents) <= least));
}

interface GrowthStep {
  readonly day: string;
  readonly cents: number;
  /** Too large for interest. */
  readonly odd: boolean;
  readonly share: number;
}

function growthSteps(growth: readonly Growth[]): GrowthStep[] {
  const steps: GrowthStep[] = [];
  for (let index = 1; index < growth.length; index++) {
    const [prev, curr] = [growth[index - 1], growth[index]];
    if (prev === undefined || curr === undefined) continue;
    const cents = curr.cents - prev.cents;
    const days = Math.max(LEAST_STEP_DAYS, daysBetween(prev.day, curr.day));
    const base = Math.max(prev.balanceCents, curr.balanceCents);
    const odd = Math.abs(cents) > Math.max(MIN_STEP_CENTS, base * MAX_DAILY_YIELD * days);
    steps.push({ day: curr.day, cents, odd, share: cents / base });
  }
  return steps;
}

/**
 * Whether an account that nothing else tells apart grows like Treasury bills or a money market fund: at least 45 days
 * and 30 balances, nine of ten steps up, no real drop, and a yield of 1.0%-7.5% a year.
 */
function isSteadyYieldAccount(growth: readonly Growth[], steps: readonly GrowthStep[]): boolean {
  const [first, latest] = [growth[0], growth.at(-1)];
  if (first === undefined || latest === undefined || growth.length < PROFILE_MIN_POINTS) return false;
  const spanDays = daysBetween(first.day, latest.day);
  if (spanDays < PROFILE_MIN_SPAN_DAYS) return false;
  if (Math.min(first.balanceCents, latest.balanceCents) < PROFILE_MIN_BALANCE_CENTS) return false;
  const moving = steps.filter(({ cents }) => cents !== 0);
  const plain = moving.filter(({ odd }) => !odd);
  if (plain.length < PROFILE_MIN_NONZERO_STEPS || moving.length - plain.length > moving.length * PROFILE_MAX_ODD_SHARE)
    return false;
  if (plain.filter(({ cents }) => cents > 0).length < plain.length * PROFILE_MIN_POSITIVE_SHARE) return false;
  if (plain.some(({ share }) => share <= -PROFILE_MAX_DAILY_DROP_RATIO)) return false;
  const annualized = plain.reduce((sum, { share }) => sum + share, 0) * (365 / spanDays);
  return annualized >= PROFILE_MIN_APR && annualized <= PROFILE_MAX_APR;
}

/**
 * Whether the growth of an account is interest that no other rule counts: a CD's is split off when it matures, and that
 * of a retirement account or a stock plan is no income.
 */
function mayYield({ kind, account }: BalancePoint): boolean {
  return !LIABILITY_KINDS.has(kind) && !NO_YIELD_KINDS.has(kind) && !CD_NAME.test(account);
}

interface MonthOfInterest {
  readonly fromDay: string;
  readonly toDay: string;
  readonly cents: number;
}

/** The interest of each month, without the first days of an account that has been seen for less than a week. */
function monthsOf(growth: readonly Growth[], steps: readonly GrowthStep[]): MonthOfInterest[] {
  const months: MonthOfInterest[] = [];
  let fromDay = growth[0]?.day ?? '';
  for (const month of new Set(steps.map(({ day }) => day.slice(0, 7)))) {
    const own = steps.filter(({ day }) => day.startsWith(month));
    const toDay = own.at(-1)?.day ?? fromDay;
    const cents = own.reduce((sum, step) => (step.odd ? sum : sum + step.cents), 0);
    if (daysBetween(fromDay, toDay) >= MIN_MONTH_SPAN_DAYS) months.push({ fromDay, toDay, cents });
    fromDay = toDay;
  }
  return months;
}

/** Estimates monthly interest for Treasury / bond / steady-yield accounts from the growth that no transfer explains. */
export function estimateTreasuryInterest(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  holdings: readonly HoldingPoint[],
  displayName: (account: string, ending: string) => string,
): ClassifiedEntry[] {
  const treasuryByHoldings = treasuryHoldingAccounts(holdings);
  const added: ClassifiedEntry[] = [];

  for (const rawPoints of groupBalances(balances).values()) {
    const latest = rawPoints.at(-1);
    const first = rawPoints[0];
    if (latest === undefined || first === undefined || !mayYield(latest)) continue;
    const acctKey = accountKey(latest.account, latest.accountEnding);
    const name = displayName(latest.account, latest.accountEnding);
    const events = collectTransferEvents(entries, acctKey, name, '', latest.day);
    const growth = growthOf(rawPoints, events);
    const steps = growthSteps(growth);
    const rows = interestRowsOf(entries, acctKey);
    if (!treasuryByHoldings.has(acctKey) && !TREASURY_ACCOUNT_NAME.test(latest.account))
      if (rows.length > 0 || !STEADY_YIELD_KINDS.has(latest.kind) || !isSteadyYieldAccount(growth, steps)) continue;

    // What rows say beyond a month's growth belongs to the month before it: interest is paid after it was earned.
    let ahead = 0;
    for (const { fromDay, toDay, cents: grown } of monthsOf(growth, steps)) {
      const paid = rows.reduce(
        (sum, { day, amountCents }) => (day > fromDay && day <= toDay ? sum - amountCents : sum),
        0,
      );
      const cents = grown - paid - ahead;
      ahead = Math.max(0, -cents);
      if (cents < MIN_INTEREST_CENTS) continue;
      added.push({
        day: toDay,
        merchant: `${name}利息（估算）`,
        amountCents: -cents,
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

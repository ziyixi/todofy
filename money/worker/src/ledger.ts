/**
 * What a range of days must satisfy before the ledger holds it: the checks the hand-over (feed.ts) and the owner's
 * import (api.ts) share, and the addition that the hand-over's own totals must agree with. No storage, no clock.
 */
import {
  AccountKind,
  LedgerTransaction_Kind as Kind,
  type LedgerTotals,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { addDays, dayCount, dayOf, isDay, type DayRange } from './days.ts';
import { DAY_MS, FEED_STALE_MS, HAND_OVER_GRACE_MS, LABEL_MAX, MERCHANT_MAX, SECURITY_MAX } from './limits.ts';

const KINDS: readonly Kind[] = [Kind.SPENDING, Kind.INCOME, Kind.TRANSFER];
const ACCOUNT_KINDS: readonly AccountKind[] = [
  AccountKind.CHECKING,
  AccountKind.SAVINGS,
  AccountKind.CREDIT,
  AccountKind.CD,
  AccountKind.INVESTMENT,
  AccountKind.HSA,
  AccountKind.STOCK_PLAN,
  AccountKind.RETIREMENT_401K,
  AccountKind.ROTH_IRA,
  AccountKind.OTHER,
  AccountKind.LOAN,
];
const INT32_MIN = -0x80000000;
const INT32_MAX = 0x7fffffff;

/** One account's balance on a day, as the feed receives it. */
export interface AccountBalance {
  readonly day: string;
  readonly account: string;
  readonly accountEnding: string;
  readonly kind: AccountKind;
  readonly balanceCents: number;
}

/** One security holding inside an account on a day, as the feed receives it. */
export interface AccountHolding {
  readonly day: string;
  readonly account: string;
  readonly accountEnding: string;
  readonly security: string;
  readonly unitsMicros: number;
  readonly priceMicros: number;
}

/** A transaction of either API: both messages have these fields. */
export interface Entry {
  readonly day: string;
  readonly merchant: string;
  readonly amountCents: number;
  readonly kind: Kind;
  readonly category: string;
  readonly parentCategory: string;
  readonly account: string;
  /** The account's last digits; empty when the source shows none. */
  readonly accountEnding: string;
  readonly pending: boolean;
  readonly excluded: boolean;
}

/** Whether a range is one the ledger takes: real days in order, at most `maxDays`, and not past tomorrow (UTC). */
export function validRange(range: DayRange, maxDays: number, now: number): boolean {
  if (!isDay(range.start) || !isDay(range.end)) return false;
  const days = dayCount(range);
  return days >= 1 && days <= maxDays && range.end <= addDays(dayOf(now), 1);
}

function filled(text: string, max: number): boolean {
  return text.trim() !== '' && text.length <= max;
}

const ENDING = /^[A-Za-z0-9]{0,8}$/;

/** What a transaction breaks, or null. */
export function entryProblem(entry: Entry, range: DayRange): 'invalid' | 'outside' | null {
  if (
    !isDay(entry.day) ||
    !filled(entry.merchant, MERCHANT_MAX) ||
    !filled(entry.account, LABEL_MAX) ||
    entry.category.length > LABEL_MAX ||
    entry.parentCategory.length > LABEL_MAX ||
    !ENDING.test(entry.accountEnding) ||
    !KINDS.includes(entry.kind)
  )
    return 'invalid';
  return entry.day < range.start || entry.day > range.end ? 'outside' : null;
}

/** Normalizes an account name for daily balances: collapses whitespace/U+FFFD and allows empty string. */
export function normalizeBalanceAccount(text: string): string {
  return text.replace(/[\s\uFFFD]+/gu, ' ').trim();
}

/** Canonical primary-key identity for one daily account balance: (day, account, account_ending, kind). */
export function balanceKey(day: string, account: string, ending: string, kind: number): string {
  return `${day}\0${account}\0${ending}\0${String(kind)}`;
}

/** Normalizes a balance entry's account name and extracts trailing last digits consistently across feed and import. */
export function normalizeBalance<T extends { readonly account: string; readonly accountEnding: string }>(entry: T): T {
  const account = normalizeBalanceAccount(entry.account);
  return withAccount({ ...entry, account });
}

/** What an account balance entry breaks, or null. Empty account name is allowed. */
export function balanceProblem(balance: AccountBalance, range: DayRange): 'invalid' | 'outside' | null {
  if (
    !isDay(balance.day) ||
    balance.account.length > LABEL_MAX ||
    !ENDING.test(balance.accountEnding) ||
    !ACCOUNT_KINDS.includes(balance.kind) ||
    !Number.isInteger(balance.balanceCents) ||
    balance.balanceCents < INT32_MIN ||
    balance.balanceCents > INT32_MAX
  )
    return 'invalid';
  return balance.day < range.start || balance.day > range.end ? 'outside' : null;
}

const MICROS_DIGITS = /^[0-9]{1,15}$/;
const MAX_MICROS = 999_999_999_999_999;

/** Parses a non-negative fixed-point micros string (10^-6 scale), or returns null if malformed or out of range. */
export function parseMicros(text: string): number | null {
  if (!MICROS_DIGITS.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_MICROS ? value : null;
}

/** Normalizes a security identifier (ticker or CUSIP): collapses whitespace, trims, uppercases. */
export function normalizeSecurity(text: string): string {
  return text
    .replace(/[\s\uFFFD]+/gu, ' ')
    .trim()
    .toUpperCase();
}

/** Canonical primary-key identity for one daily holding: (day, account, account_ending, security). */
export function holdingKey(day: string, account: string, ending: string, security: string): string {
  return `${day}\0${account}\0${ending}\0${security}`;
}

/** Normalizes a holding entry's account name, trailing last digits, and security identifier. */
export function normalizeHolding<
  T extends { readonly account: string; readonly accountEnding: string; readonly security: string },
>(entry: T): T {
  const withAcct = normalizeBalance(entry);
  return { ...withAcct, security: normalizeSecurity(entry.security) };
}

/** Exact USD cents = round(unitsMicros * priceMicros / 10^10), using BigInt to avoid float drift. */
export function holdingValueCents(unitsMicros: number, priceMicros: number): number {
  const product = BigInt(unitsMicros) * BigInt(priceMicros);
  return Number((product + 5_000_000_000n) / 10_000_000_000n);
}

/** What a holding entry breaks, or null. Empty account name is allowed; positive units require positive unit price. */
export function holdingProblem(holding: AccountHolding, range: DayRange): 'invalid' | 'outside' | 'unpriced' | null {
  if (
    !isDay(holding.day) ||
    holding.account.length > LABEL_MAX ||
    !ENDING.test(holding.accountEnding) ||
    !filled(holding.security, SECURITY_MAX) ||
    !Number.isSafeInteger(holding.unitsMicros) ||
    holding.unitsMicros < 0 ||
    holding.unitsMicros > MAX_MICROS ||
    !Number.isSafeInteger(holding.priceMicros) ||
    holding.priceMicros < 0 ||
    holding.priceMicros > MAX_MICROS
  )
    return 'invalid';
  if (holding.day < range.start || holding.day > range.end) return 'outside';
  if (holding.unitsMicros > 0 && holding.priceMicros <= 0) return 'unpriced';
  return null;
}

const ANOMALY_BALANCE_FLOOR_CENTS = 10_000;
const ANOMALY_BALANCE_MULTIPLE = 20;
const ANOMALY_QTY_MIN = 50;
const ANOMALY_QTY_MAX = 200;
const ANOMALY_VALUE_MULTIPLE = 20;
const ANOMALY_MAX_GAP_DAYS = 15;

export interface HoldingAnomalyInput {
  readonly day: string;
  readonly account: string;
  readonly account_ending: string;
  readonly security: string;
  readonly units_micros: number;
  readonly price_micros: number;
}

function is100xJump(prev: HoldingAnomalyInput, curr: HoldingAnomalyInput): boolean {
  if (prev.units_micros <= 0 || curr.units_micros <= 0) return false;
  if (dayCount({ start: prev.day, end: curr.day }) > ANOMALY_MAX_GAP_DAYS) return false;
  const qtyRatio = curr.units_micros / prev.units_micros;
  const hundredX =
    (qtyRatio >= ANOMALY_QTY_MIN && qtyRatio <= ANOMALY_QTY_MAX) ||
    (qtyRatio >= 1 / ANOMALY_QTY_MAX && qtyRatio <= 1 / ANOMALY_QTY_MIN);
  if (!hundredX) return false;
  const prevVal = holdingValueCents(prev.units_micros, prev.price_micros);
  const currVal = holdingValueCents(curr.units_micros, curr.price_micros);
  if (prevVal <= 0 || currVal <= 0) return false;
  const valRatio = currVal / prevVal;
  return valRatio >= ANOMALY_VALUE_MULTIPLE || valRatio <= 1 / ANOMALY_VALUE_MULTIPLE;
}

/**
 * Guard against 100x quantity anomalies (e.g. short-term Treasury bills quoted as face value vs 100-unit price):
 * refuses a batch when an implied holding value is >= 20x the account's same-day positive balance or when a security
 * jumps ~100x in quantity with a matching >= 20x jump in implied value.
 */
export function holdingAnomalyProblem(
  rows: readonly HoldingAnomalyInput[],
  positiveBalanceByDayAndAccount: ReadonlyMap<string, number>,
  priorByAccountAndSecurity: ReadonlyMap<string, HoldingAnomalyInput>,
): 'quantity_anomaly' | null {
  const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const lastSeen = new Map<string, HoldingAnomalyInput>(priorByAccountAndSecurity);
  for (const row of sorted) {
    const acctBal = positiveBalanceByDayAndAccount.get(`${row.day}\0${row.account}\0${row.account_ending}`);
    if (acctBal !== undefined && acctBal >= ANOMALY_BALANCE_FLOOR_CENTS) {
      const valueCents = holdingValueCents(row.units_micros, row.price_micros);
      if (valueCents >= acctBal * ANOMALY_BALANCE_MULTIPLE) return 'quantity_anomaly';
    }
    const secKey = `${row.account}\0${row.account_ending}\0${row.security}`;
    const prev = lastSeen.get(secKey);
    if (prev !== undefined && is100xJump(prev, row)) return 'quantity_anomaly';
    lastSeen.set(secKey, row);
  }
  return null;
}

/** Last digits at the end of an account's name, with the signs banks put before them: "Card (…1234)", "Card - 1234". */
const NAME_ENDING = /[\s([（·•.…*#-]+x*(\d{4})[)\]）]*$/i;

/**
 * The row with its account's name and last digits apart: some names end in the digits, and the same account must not be
 * two. Other digits at the end (a year) stay in the name when the source says what the last digits are.
 */
export function withAccount<T extends { readonly account: string; readonly accountEnding: string }>(entry: T): T {
  const match = NAME_ENDING.exec(entry.account);
  const ending = match?.[1] ?? '';
  const name = entry.account.slice(0, match?.index).trim();
  if (ending === '' || name === '' || (entry.accountEnding !== '' && entry.accountEnding !== ending)) return entry;
  return { ...entry, account: name, accountEnding: ending };
}

/** Income (positive) and spending less refunds, in cents. */
function added(entries: readonly Entry[]): { readonly income: number; readonly spending: number } {
  let income = 0;
  let spending = 0;
  for (const entry of entries) {
    if (entry.kind === Kind.INCOME) income -= entry.amountCents;
    if (entry.kind === Kind.SPENDING) spending += entry.amountCents;
  }
  return { income, spending };
}

/** Whether the source counts it: its spending passes over what has no category. */
const categorised = (entry: Entry) => entry.kind !== Kind.SPENDING || entry.category !== '';

/**
 * How the transactions disagree with the source's totals, or null. The source leaves an excluded category out of its
 * totals in some views and counts it in others, and it leaves spending without a category out, so any of these readings
 * is accepted, but one reading for both totals.
 */
export function totalsProblem(
  entries: readonly Entry[],
  totals: Pick<LedgerTotals, 'transactionCount' | 'incomeCents' | 'spendingCents'>,
): 'count_differs' | 'income_differs' | 'spending_differs' | null {
  if (entries.length !== totals.transactionCount) return 'count_differs';
  const counted = entries.filter((entry) => !entry.excluded);
  const readings = [entries, counted, entries.filter(categorised), counted.filter(categorised)]
    .map(added)
    .filter((reading) => reading.income === totals.incomeCents);
  if (readings.length === 0) return 'income_differs';
  return readings.some((reading) => reading.spending === totals.spendingCents) ? null : 'spending_differs';
}

/** Whether the hand-over worked before and is late now. */
export function feedStale(feedTime: number | null, now: number): feedTime is number {
  return feedTime !== null && now - feedTime > FEED_STALE_MS;
}

/** When the newest hand-over that should be in by now was due: they come once a day, at the time of the last one. */
export function newestMissed(feedTime: number, now: number): number {
  return feedTime + Math.floor((now - HAND_OVER_GRACE_MS - feedTime) / DAY_MS) * DAY_MS;
}

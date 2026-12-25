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
import { FEED_STALE_MS, LABEL_MAX, MERCHANT_MAX } from './limits.ts';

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
export function feedStale(feedTime: number | null, now: number): boolean {
  return feedTime !== null && now - feedTime > FEED_STALE_MS;
}

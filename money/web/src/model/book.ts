/**
 * The ledger as every view reads it: one row a transaction, with its month, its top category and an income's source
 * worked out once. Rows the finance app leaves out of its own totals are counted and left out here too.
 */
import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type { Transaction } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import type { Colour } from '@ziyixi/ui-charts';
import { monthOf, within, type DayRange, type MonthRange } from './months.ts';
import {
  classifyLedger,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
  type ReviewItem,
} from './rules/index.ts';

export type { BalanceKind, BalancePoint, HoldingPoint, ReviewItem } from './rules/index.ts';
export {
  EQUITY_INCOME_NAME,
  EXACT_EQUITY_INCOME_NAME,
  EXACT_RETIREMENT_INCOME_NAME,
  HEALTH_INCOME_NAME,
  RETIREMENT_INCOME_NAME,
  toBalancePoint,
  toHoldingPoint,
  TREASURY_INTEREST_NAME,
} from './rules/index.ts';

export type RowKind = 'spending' | 'income' | 'transfer';

export interface Row {
  readonly day: string;
  readonly month: number;
  readonly merchant: string;
  /** US cents: positive when money leaves an account. */
  readonly cents: number;
  readonly kind: RowKind;
  /** The top category; for income, where it came from. */
  readonly group: string;
  /** The category itself, the same as `group` when it has no parent. */
  readonly category: string;
  /** What the page calls the account; one account, one name (accountNames). */
  readonly account: string;
  /** The account's name and last digits at the bank: how a transfer writes them. */
  readonly bank: { readonly name: string; readonly ending: string };
  /** Estimated from daily balance jumps rather than an exact transaction row. */
  readonly estimated?: boolean;
  /** Known savings/investment destination resolved by classification rules. */
  readonly place?: string;
  /** Broad savings placement category. */
  readonly savingsKind?: 'investment' | 'retirement' | 'savings';
  /** Structured income-source classification for flow chart and 3-part income summary. */
  readonly sourceKind?: 'equity' | 'retirement' | 'interest';
  /** Internal rebalance/fund purchase inside an HSA or investment account. */
  readonly skipMove?: boolean;
}

/** A top category and the colour it keeps in every chart, whatever range is shown. */
export interface Group {
  readonly name: string;
  readonly colour: Colour;
}

export interface Book {
  /** Oldest first. */
  readonly rows: readonly Row[];
  /** The top categories of the spending, the largest first; the ones after the sixth share the neutral. */
  readonly groups: readonly Group[];
  /** The ledger's first and last day. */
  readonly start: string;
  readonly end: string;
  /** The days between them that it was never given. */
  readonly missing: readonly DayRange[];
  /** How many rows the finance app leaves out of its totals. */
  readonly excluded: number;
  /** The spending rows without a category. */
  readonly unsorted: readonly Row[];
  /** Items needing owner review (待查), excluded from both income and spending totals. */
  readonly review: readonly ReviewItem[];
  /** Known account kinds by display account name, derived from daily account balances. */
  readonly accountKinds: ReadonlyMap<string, BalanceKind>;
  /** The first month with a balance of each kind of account: before it nothing says what such an account took in. */
  readonly kindsSince: ReadonlyMap<BalanceKind, number>;
}

export const UNSORTED = '没有分类';

/** Green is what was saved, everywhere on the page; the categories take the other checked slots (SERIES_ORDER). */
export const SAVED: Colour = 6;
const GROUP_COLOURS: readonly Colour[] = [1, 4, 3, 5, 7, 8];
/** Income and what passes through: no category, so no series colour. */
export const PLAIN: Colour = 'neutral';

const KINDS: Readonly<Partial<Record<Kind, RowKind>>> = {
  [Kind.SPENDING]: 'spending',
  [Kind.INCOME]: 'income',
  [Kind.TRANSFER]: 'transfer',
};

export type Entry = Pick<
  Transaction,
  'day' | 'merchant' | 'amountCents' | 'kind' | 'category' | 'parentCategory' | 'account' | 'accountEnding' | 'excluded'
>;

/** An account goes by its name, and by its last digits too when another one has that name, with digits or without. */
function accountNames(
  entries: readonly Entry[],
  balances: readonly BalancePoint[],
): (entry: Pick<Entry, 'account' | 'accountEnding'>) => string {
  const endings = new Map<string, Set<string>>();
  for (const { account, accountEnding } of entries)
    endings.set(account, (endings.get(account) ?? new Set<string>()).add(accountEnding));
  for (const { account, accountEnding } of balances)
    endings.set(account, (endings.get(account) ?? new Set<string>()).add(accountEnding));
  return ({ account, accountEnding }) => {
    const base = account === '' ? '（无名称）' : account;
    return accountEnding !== '' && (endings.get(account)?.size ?? 0) > 1 ? `${base} ··${accountEnding}` : base;
  };
}

function rowOf(entry: ClassifiedEntry, accountName: string): Row | null {
  const kind = KINDS[entry.kind];
  if (kind === undefined) return null;
  const nameless = kind === 'spending' ? UNSORTED : entry.merchant;
  const category = entry.category || nameless;
  return {
    day: entry.day,
    month: monthOf(entry.day),
    merchant: entry.merchant,
    cents: entry.amountCents,
    kind,
    group: entry.parentCategory || category,
    category,
    account: accountName,
    bank: { name: entry.account, ending: entry.accountEnding },
    ...(entry.estimated === true ? { estimated: true } : {}),
    ...(entry.place === undefined ? {} : { place: entry.place }),
    ...(entry.savingsKind === undefined ? {} : { savingsKind: entry.savingsKind }),
    ...(entry.sourceKind === undefined ? {} : { sourceKind: entry.sourceKind }),
    ...(entry.skipMove === true ? { skipMove: true } : {}),
  };
}

/** The sum of a key's rows, by key. */
export function sumBy(rows: readonly Row[], key: (row: Row) => string): Map<string, number> {
  const sums = new Map<string, number>();
  for (const row of rows) sums.set(key(row), (sums.get(key(row)) ?? 0) + row.cents);
  return sums;
}

/** The entries of `sums`, the largest first. */
export function ranked(sums: ReadonlyMap<string, number>): [string, number][] {
  return [...sums].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

export function total(rows: readonly Row[]): number {
  return rows.reduce((sum, row) => sum + row.cents, 0);
}

/** Money earned, positive. */
export function income(rows: readonly Row[]): number {
  return 0 - total(rows.filter((row) => row.kind === 'income'));
}

/** Money spent, less refunds. */
export function spending(rows: readonly Row[]): number {
  return total(rows.filter((row) => row.kind === 'spending'));
}

export function inRange(rows: readonly Row[], range: MonthRange): Row[] {
  return rows.filter((row) => within(row.month, range));
}

function firstMonths(balances: readonly BalancePoint[]): Map<BalanceKind, number> {
  const months = new Map<BalanceKind, number>();
  for (const { kind, day } of balances) months.set(kind, Math.min(months.get(kind) ?? Infinity, monthOf(day)));
  return months;
}

export interface BookOptions {
  /** The ledger's first and last day. */
  readonly start: string;
  readonly end: string;
  readonly missing: readonly DayRange[];
  /** Categories that come first, in this order: an earlier year keeps the colours of the newest one. */
  readonly first?: readonly string[];
  /** Daily account balances for balance-driven classification rules. */
  readonly balances?: readonly BalancePoint[];
  /** Daily security holdings for exact equity vesting, retirement contributions, and security transfers. */
  readonly holdings?: readonly HoldingPoint[];
}

export function makeBook(
  entries: readonly Entry[],
  { first = [], balances = [], holdings = [], ...days }: BookOptions,
): Book {
  const excludedCount = entries.filter((entry) => entry.excluded).length;
  const classified = classifyLedger(entries, balances, holdings);
  const counted = classified.entries.filter((entry) => !entry.excluded);
  const nameOf = accountNames(entries, balances);
  const rows = counted.map((entry) => rowOf(entry, nameOf(entry))).filter((row) => row !== null);
  const spent = rows.filter((row) => row.kind === 'spending');
  const names = ranked(sumBy(spent, (row) => row.group))
    .filter(([, cents]) => cents > 0)
    .map(([name]) => name);
  const groups = [...new Set([...first, ...names])].map((name, index) => ({
    name,
    colour: GROUP_COLOURS[index] ?? PLAIN,
  }));
  return {
    rows,
    groups,
    ...days,
    excluded: excludedCount,
    unsorted: spent.filter((row) => row.category === UNSORTED),
    review: classified.review,
    accountKinds: classified.accountKinds,
    kindsSince: firstMonths(balances),
  };
}

export function colourOf(book: Book, group: string): Colour {
  return book.groups.find((each) => each.name === group)?.colour ?? PLAIN;
}

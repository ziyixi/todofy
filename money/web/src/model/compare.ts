/**
 * Why a range cost more or less than another one: each category's change, with one-off large payments apart, and a
 * change split into how often and how much each time.
 */
import { total, type Book, type Row } from './book.ts';
import { shownGroup, shownGroups } from './flow.ts';
import { firstDay, lastDay, monthOf, within, type MonthRange } from './months.ts';

/** What a range is compared with: the same months a year before, or the months right before it. */
export type Against = 'year' | 'before';

export interface Pair {
  readonly now: readonly Row[];
  readonly then: readonly Row[];
  readonly thenRange: MonthRange;
  /** What the other range is called: 去年同期, 上个月. */
  readonly name: string;
  /** Whether the ledger holds the whole of the other range. */
  readonly known: boolean;
}

/** From this amount on, a payment that does not come every month stands apart, and its refund with it. */
export const LARGE = 40_000;
/** A merchant with a large payment in this many months in a row is a regular one (the rent). */
const REGULAR_MONTHS = 3;

const isLarge = (row: Row) => row.kind === 'spending' && Math.abs(row.cents) >= LARGE;

/** The merchants whose large payments come month after month. */
export function regulars(rows: readonly Row[]): Set<string> {
  const months = new Map<string, Set<number>>();
  for (const row of rows.filter((each) => isLarge(each) && each.cents > 0)) {
    const seen = months.get(row.merchant) ?? new Set<number>();
    months.set(row.merchant, seen.add(row.month));
  }
  const found = new Set<string>();
  for (const [merchant, seen] of months) {
    const inRow = [...seen].some((month) =>
      Array.from({ length: REGULAR_MONTHS }, (_, step) => month + step).every((each) => seen.has(each)),
    );
    if (inRow) found.add(merchant);
  }
  return found;
}

/**
 * The spending of `range` and of the range it is compared with. While the last month is not over, the other range stops
 * at the same day of its month, so that both hold as many days.
 */
export function pairOf(book: Book, range: MonthRange, against: Against): Pair {
  const length = range.to - range.from + 1;
  const back = against === 'year' ? 12 : length;
  const thenRange = { from: range.from - back, to: range.to - back };
  const running = range.to === monthOf(book.end) && book.end !== lastDay(range.to);
  const cut = running ? `${firstDay(thenRange.to).slice(0, 8)}${book.end.slice(8, 10)}` : lastDay(thenRange.to);
  const spent = book.rows.filter((row) => row.kind === 'spending');
  const before = length === 1 ? '上个月' : `前 ${length} 个月`;
  return {
    now: spent.filter((row) => within(row.month, range)),
    then: spent.filter((row) => within(row.month, thenRange) && row.day <= cut),
    thenRange,
    name: against === 'year' ? '去年同期' : before,
    known: book.start !== '' && book.start <= firstDay(thenRange.from),
  };
}

/** One line of the comparison: a category's everyday spending, or the one-off large payments of all of them. */
export interface Change {
  /** The category, or null for the one-off large payments. */
  readonly group: string | null;
  readonly cents: number;
}

export interface Reasons {
  readonly before: number;
  readonly after: number;
  /** The largest increase first; what did not change is left out. */
  readonly changes: readonly Change[];
  readonly isOneOff: (row: Row) => boolean;
}

export function reasonsOf(book: Book, pair: Pair): Reasons {
  const regular = regulars(book.rows);
  const isOneOff = (row: Row) => isLarge(row) && !regular.has(row.merchant);
  const [now, then] = [pair.now, pair.then].map((rows) => rows.filter((row) => !isOneOff(row)));
  const of = (rows: readonly Row[] | undefined, group: string) =>
    total((rows ?? []).filter((row) => shownGroup(book, row.group) === group));
  const changes: Change[] = shownGroups(book).map((group) => ({ group, cents: of(now, group) - of(then, group) }));
  changes.push({ group: null, cents: total(pair.now.filter(isOneOff)) - total(pair.then.filter(isOneOff)) });
  return {
    before: total(pair.then),
    after: total(pair.now),
    changes: changes.filter(({ cents }) => Math.abs(cents) >= 100).sort((a, b) => b.cents - a.cents),
    isOneOff,
  };
}

/** How often and how much each time, in one range. */
export interface Times {
  readonly count: number;
  readonly cents: number;
  /** Per payment, refunds taken off. */
  readonly each: number;
}

export interface Halves {
  readonly name: string;
  readonly then: Times;
  readonly now: Times;
  /** The change that comes from paying more or less often. */
  readonly byCount: number;
  /** The change that comes from each payment being dearer or cheaper; with `byCount` it is the whole change. */
  readonly byPrice: number;
}

function timesOf(rows: readonly Row[]): Times {
  const count = rows.filter((row) => row.cents > 0).length;
  const cents = total(rows);
  return { count, cents, each: count === 0 ? 0 : cents / count };
}

/**
 * Splits a change in two: more or fewer payments at the average of both prices, and the rest, which is the price. With
 * payments on one side only there is no price to compare: all of it is the number of payments.
 */
export function halve(name: string, thenRows: readonly Row[], nowRows: readonly Row[]): Halves {
  const [then, now] = [timesOf(thenRows), timesOf(nowRows)];
  const cents = now.cents - then.cents;
  if (then.count === 0 || now.count === 0) return { name, then, now, byCount: cents, byPrice: 0 };
  const byCount = Math.round(((now.count - then.count) * (then.each + now.each)) / 2);
  return { name, then, now, byCount, byPrice: cents - byCount };
}

/** The categories inside a change, the largest change first, each split in two. */
export function halvesOf(book: Book, pair: Pair, reasons: Reasons, group: string): Halves[] {
  const inside = (rows: readonly Row[]) =>
    rows.filter((row) => shownGroup(book, row.group) === group && !reasons.isOneOff(row));
  const [now, then] = [inside(pair.now), inside(pair.then)];
  return [...new Set([...now, ...then].map((row) => row.category))]
    .map((name) =>
      halve(
        name,
        then.filter((row) => row.category === name),
        now.filter((row) => row.category === name),
      ),
    )
    .sort((a, b) => Math.abs(b.now.cents - b.then.cents) - Math.abs(a.now.cents - a.then.cents));
}

/** 次数多了, 每次更贵: which half of a change weighs more, in words. */
export function halfWords({ then, now, byCount, byPrice }: Halves): string {
  if (then.count === 0) return '那时候没有';
  if (now.count === 0) return '这次没有';
  if (Math.abs(byCount) >= Math.abs(byPrice)) return byCount > 0 ? '次数多了' : '次数少了';
  return byPrice > 0 ? '每次更贵' : '每次便宜了';
}

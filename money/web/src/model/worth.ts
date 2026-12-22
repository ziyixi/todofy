/**
 * The change of the net worth month by month, split into what was saved (income less spending) and the rest. The rest is
 * mostly the market; money an employer pays straight into a pension never passes a bank and is in it too.
 */
import { income, spending, type Book } from './book.ts';
import { firstDay, lastDay, monthOf, monthsIn, type MonthRange } from './months.ts';

export interface WorthDay {
  readonly day: string;
  readonly assetsCents: number;
  readonly debtsCents: number;
}

export interface WorthMonth {
  readonly month: number;
  /** Null while the ledger does not know the net worth at both ends of the month. */
  readonly change: number | null;
  /** Income less spending. */
  readonly saved: number;
  readonly rest: number | null;
}

/** The last known net worth of each month. */
function monthEnds(days: readonly WorthDay[]): Map<number, WorthDay> {
  const ends = new Map<number, WorthDay>();
  for (const day of days) {
    const known = ends.get(monthOf(day.day));
    if (known === undefined || known.day < day.day) ends.set(monthOf(day.day), day);
  }
  return ends;
}

/** A month's last value counts as its end within this many days of it; the running month's last value always does. */
const NEAR_END_DAYS = 5;

function isEnd(day: WorthDay, book: Book): boolean {
  const month = monthOf(day.day);
  if (month === monthOf(book.end)) return true;
  return Number(lastDay(month).slice(8, 10)) - Number(day.day.slice(8, 10)) <= NEAR_END_DAYS;
}

/** The days to ask for: the month before the range too, whose end is where the first change starts. */
export function worthDays(range: MonthRange): { readonly start: string; readonly end: string } {
  return { start: firstDay(range.from - 1), end: lastDay(range.to) };
}

export function worthMonths(book: Book, days: readonly WorthDay[], range: MonthRange): WorthMonth[] {
  const ends = monthEnds(days);
  const value = (month: number): number | null => {
    const end = ends.get(month);
    return end === undefined || !isEnd(end, book) ? null : end.assetsCents - end.debtsCents;
  };
  return monthsIn(range).map((month) => {
    const rows = book.rows.filter((row) => row.month === month);
    const saved = income(rows) - spending(rows);
    // Before the ledger's first day the savings are not known either.
    const covered = book.start !== '' && book.start <= firstDay(month);
    const [before, after] = covered ? [value(month - 1), value(month)] : [null, null];
    const known = before === null || after === null ? null : after - before;
    return { month, change: known, saved, rest: known === null ? null : known - saved };
  });
}

/** The sums over the months whose change is known. */
export function worthSum(months: readonly WorthMonth[]): WorthMonth | null {
  const known = months.filter((each) => each.change !== null);
  const first = known[0];
  if (first === undefined) return null;
  const add = (of: (each: WorthMonth) => number | null) => known.reduce((sum, each) => sum + (of(each) ?? 0), 0);
  return {
    month: first.month,
    change: add((each) => each.change),
    saved: add((each) => each.saved),
    rest: add((each) => each.rest),
  };
}

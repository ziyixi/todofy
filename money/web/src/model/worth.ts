/**
 * The change of the net worth month by month, split into what was saved (income less spending) and the rest. The rest is
 * mostly the market. Stock and 401(k) deposits are in the income where the balances or holdings show them; where they
 * do not, such money never passed a bank and is in the rest too.
 */
import { income, spending, type Book } from './book.ts';
import { addDays, firstDay, lastDay, monthOf, monthsIn, type MonthRange } from './months.ts';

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

/** The net worth of a day, and what of it the ledger's own rows do not explain. */
interface Level {
  readonly day: string;
  readonly net: number;
  /** The net worth less all that was saved up to that day: a payday or a bill does not move it. */
  readonly rest: number;
}

function levels({ rows }: Book, days: readonly WorthDay[]): Level[] {
  let next = 0;
  let saved = 0;
  return days.map(({ day, assetsCents, debtsCents }) => {
    for (let row = rows[next]; row !== undefined && row.day <= day; row = rows[++next])
      if (row.kind !== 'transfer') saved -= row.cents;
    const net = assetsCents - debtsCents;
    return { day, net, rest: net - saved };
  });
}

/** A blip lasts at most this many days, */
const BLIP_DAYS = 3;
/** moves at least this share of the net worth, */
const BLIP_SHARE = 0.03;
/** and has its neighbours at most this many days apart. */
const BLIP_REACH = 7;

/** Whether the values between two days leave their level, all to one side, and are back on it afterwards. */
function awayBetween(all: readonly Level[], before: number, after: number): boolean {
  const [from, to] = [all[before], all[after]];
  if (from === undefined || to === undefined || to.day > addDays(from.day, BLIP_REACH)) return false;
  const away = all.slice(before + 1, after).map((each) => each.rest - from.rest);
  const least = Math.min(...away.map(Math.abs));
  const oneSide = away.every((each) => each > 0) || away.every((each) => each < 0);
  return oneSide && least >= Math.abs(from.net) * BLIP_SHARE && Math.abs(to.rest - from.rest) < least / 2;
}

/**
 * The days without the blips: a bank that did not answer the finance app for a day takes its account out of the net
 * worth until the next one, and a month must not end on such a day. The newest day may be one, as only later days tell.
 */
function steady(all: readonly Level[]): Level[] {
  const blips = new Set<number>();
  for (let before = 0; before < all.length; before++)
    for (let after = before + 2; after <= before + BLIP_DAYS + 1; after++)
      if (awayBetween(all, before, after)) for (let at = before + 1; at < after; at++) blips.add(at);
  return all.filter((_, at) => !blips.has(at));
}

/** The last level of each month. */
function monthEnds(all: readonly Level[]): Map<number, Level> {
  return new Map(all.map((level) => [monthOf(level.day), level]));
}

/** A month's last value counts as its end within this many days of it; the running month's last value always does. */
const NEAR_END_DAYS = 5;

function isEnd({ day }: Level, book: Book): boolean {
  const month = monthOf(day);
  if (month === monthOf(book.end)) return true;
  return Number(lastDay(month).slice(8, 10)) - Number(day.slice(8, 10)) <= NEAR_END_DAYS;
}

/** The days to ask for: the month before the range too, whose end is where the first change starts. */
export function worthDays(range: MonthRange): { readonly start: string; readonly end: string } {
  return { start: firstDay(range.from - 1), end: lastDay(range.to) };
}

/** Whether the ledger has every day after `day` to the end of the month: without one the savings are not known either. */
function covers({ start, missing }: Book, day: string, month: number): boolean {
  const last = lastDay(month);
  return start !== '' && start <= firstDay(month) && !missing.some((gap) => gap.end > day && gap.start <= last);
}

export function worthMonths(book: Book, days: readonly WorthDay[], range: MonthRange): WorthMonth[] {
  const ends = monthEnds(steady(levels(book, days)));
  const level = (month: number): Level | null => {
    const end = ends.get(month);
    return end === undefined || !isEnd(end, book) ? null : end;
  };
  return monthsIn(range).map((month) => {
    const rows = book.rows.filter((row) => row.month === month);
    const saved = income(rows) - spending(rows);
    const [before, after] = [level(month - 1), level(month)];
    const known = before !== null && after !== null && covers(book, before.day, month);
    const rest = known ? after.rest - before.rest : null;
    return { month, change: rest === null ? null : saved + rest, saved, rest };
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

/**
 * Months and days as the ledger dates them: a day is YYYY-MM-DD text, a month the number of months since year 0, so a
 * range of months may cross a new year. No time zone: the bank data has none.
 */

/** A range of months, both ends included. */
export interface MonthRange {
  readonly from: number;
  readonly to: number;
}

export interface DayRange {
  readonly start: string;
  readonly end: string;
}

const two = (value: number) => String(value).padStart(2, '0');

export function monthOf(day: string): number {
  return Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
}

export function yearOf(month: number): number {
  return Math.floor(month / 12);
}

/** 1 to 12. */
export function monthNumber(month: number): number {
  return (month % 12) + 1;
}

export function firstDay(month: number): string {
  return `${yearOf(month)}-${two(monthNumber(month))}-01`;
}

export function lastDay(month: number): string {
  const days = new Date(Date.UTC(yearOf(month), monthNumber(month), 0)).getUTCDate();
  return `${firstDay(month).slice(0, 8)}${two(days)}`;
}

/** The day `count` days after `day`. */
export function addDays(day: string, count: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);
}

export function monthsIn({ from, to }: MonthRange): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
}

export function within(month: number, { from, to }: MonthRange): boolean {
  return month >= from && month <= to;
}

export function sameRange(a: MonthRange, b: MonthRange): boolean {
  return a.from === b.from && a.to === b.to;
}

/** `#2026-04/2026-08`: a range as the page's address has it. */
export function rangeHash({ from, to }: MonthRange): string {
  return `#${firstDay(from).slice(0, 7)}/${firstDay(to).slice(0, 7)}`;
}

/** The range an address names, or null. */
export function rangeOfHash(hash: string): MonthRange | null {
  const [, from, to] = /^#(\d{4}-(?:0[1-9]|1[0-2]))\/(\d{4}-(?:0[1-9]|1[0-2]))$/.exec(hash) ?? [];
  return from === undefined || to === undefined || from > to ? null : { from: monthOf(from), to: monthOf(to) };
}

/** 12 月, or 2025 年 12 月 when the year is not the one a reader would assume. */
export function monthName(month: number, assumed: number): string {
  const name = `${monthNumber(month)} 月`;
  return yearOf(month) === assumed ? name : `${yearOf(month)} 年 ${name}`;
}

/** What a range is called in a sentence; `end` is the ledger's last day, which a month may stop short at. */
export function rangeName({ from, to }: MonthRange, end: string): string {
  const now = monthOf(end);
  const year = yearOf(now);
  if (from === to) {
    const short = from === now && end !== lastDay(now);
    return `${monthName(from, year)}${short ? `（到 ${Number(end.slice(8, 10))} 日）` : ''}`;
  }
  if (to === now && from === year * 12) return '今年到现在';
  if (to === now && to - from === 11) return '最近 12 个月';
  const last = yearOf(from) === yearOf(to) ? `${monthNumber(to)} 月` : monthName(to, NaN);
  return `${monthName(from, yearOf(from) === yearOf(to) ? year : NaN)}到 ${last}`;
}

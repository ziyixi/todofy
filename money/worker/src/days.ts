/**
 * Calendar days (YYYY-MM-DD, as the bank data's source dates its transactions, without a time zone) and ranges of them,
 * both ends included. The ledger keeps the days it was given as a sorted list of ranges that neither touch nor overlap.
 */
import { DAY_MS } from './limits.ts';

export interface DayRange {
  readonly start: string;
  readonly end: string;
}

/** The UTC day of `ms`. */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function msOf(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** Whether `day` is a day of the calendar: 2026-02-30 has the shape, but is none. */
export function isDay(day: string): boolean {
  if (!/^20\d\d-\d\d-\d\d$/.test(day)) return false;
  const ms = msOf(day);
  return !Number.isNaN(ms) && dayOf(ms) === day;
}

/** The day `count` days after `day`. */
export function addDays(day: string, count: number): string {
  return dayOf(msOf(day) + count * DAY_MS);
}

/** How many days a range holds; 0 or less when its end is before its start. */
export function dayCount(range: DayRange): number {
  return (msOf(range.end) - msOf(range.start)) / DAY_MS + 1;
}

/** Whole calendar days from `start` to `end` (0 when equal, positive when `end` is later). */
export function dayDiff(start: string, end: string): number {
  return Math.round((msOf(end) - msOf(start)) / DAY_MS);
}

/** The ranges with `added` in them, ranges that touch or overlap joined into one. */
export function withRange(ranges: readonly DayRange[], added: DayRange): DayRange[] {
  let { start, end } = added;
  const apart: DayRange[] = [];
  for (const range of ranges) {
    if (addDays(range.end, 1) < start || range.start > addDays(end, 1)) {
      apart.push(range);
      continue;
    }
    if (range.start < start) start = range.start;
    if (range.end > end) end = range.end;
  }
  return [...apart, { start, end }].sort((a, b) => (a.start < b.start ? -1 : 1));
}

/** The days between the ranges, oldest first. */
export function gaps(ranges: readonly DayRange[]): DayRange[] {
  return ranges.slice(1).map((range, index) => ({
    start: addDays(ranges[index]?.end ?? range.start, 1),
    end: addDays(range.start, -1),
  }));
}

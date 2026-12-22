/**
 * Records by the browser's days: what a `:summarize` answer (the days that have rows) gives a `history`, the hours of a
 * short stretch from the records themselves, and a list put into the day groups `Records` shows.
 */
import { clock } from './axis.ts';
import type { ColumnSeries } from './columns.ts';
import type { HistoryBins } from './history.ts';
import type { RecordGroup, RecordRow } from './lists.ts';
import { DAY, dayWords, HOUR, READY_RANGES, type ReadyRange, type Span } from './range.ts';

/** The stretches to press where the counts are by day: 今天 in place of 24 小时, which begins within a day. */
export const DAY_RANGES: readonly ReadyRange[] = [{ value: '1d', name: '今天' }, ...READY_RANGES.slice(1)];

/** A series without its numbers: they come from the days or the records. */
export type SeriesName = Omit<ColumnSeries, 'values'>;

export interface DayCounts {
  /** YYYY-MM-DD in the browser's zone. */
  readonly day: string;
  /** How many, one number for each series. */
  readonly values: readonly number[];
}

const two = (value: number) => String(value).padStart(2, '0');

function midnight(ms: number, days = 0): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

function dayText(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Every day from the one `start` falls on to today: a day the answer leaves out had none. */
export function dayBins({
  start,
  now,
  days,
  series,
}: {
  /** When the oldest record is from; null while there is none. */
  readonly start: number | null;
  readonly now: number;
  readonly days: readonly DayCounts[];
  readonly series: readonly SeriesName[];
}): HistoryBins {
  const first = midnight(Math.min(start ?? now, now));
  // Counted in calendar days: a day with a clock change is an hour short or long.
  const at = Array.from({ length: Math.round((midnight(now) - first) / DAY) + 1 }, (_, index) =>
    midnight(first, index),
  );
  const known = new Map(days.map((each) => [each.day, each.values]));
  const counts = at.map((ms) => known.get(dayText(ms)));
  return {
    at,
    to: midnight(now, 1),
    series: series.map((each, index) => ({ ...each, values: counts.map((values) => values?.[index] ?? 0) })),
  };
}

/** Whether `span` is short enough for its hours to be the chart. */
export const isShort = (span: Span | null): span is Span => span !== null && span[1] - span[0] <= 49 * HOUR;

/** The hours of a short stretch, counted from its records: each with when it was, and the place of its series. */
export function hourBins(
  [from, to]: Span,
  series: readonly SeriesName[],
  records: readonly (readonly [at: number, series: number])[],
): HistoryBins {
  const at = Array.from({ length: Math.ceil((to - from) / HOUR) }, (_, index) => from + index * HOUR);
  const values = series.map(() => at.map(() => 0));
  for (const [ms, place] of records) {
    const row = values[place];
    const hour = Math.floor((ms - from) / HOUR);
    if (row?.[hour] !== undefined) row[hour] += 1;
  }
  return { at, to, series: series.map((each, index) => ({ ...each, values: values[index] ?? [] })) };
}

/** The records by day, in the order they come; `line` is given a record and its time of day. */
export function dayGroups<T>(
  records: readonly T[],
  at: (record: T) => number,
  line: (record: T, time: string) => RecordRow,
  note?: (records: readonly T[]) => string,
): readonly RecordGroup[] {
  const groups = new Map<string, T[]>();
  for (const record of records) {
    const day = dayWords(at(record));
    groups.set(day, [...(groups.get(day) ?? []), record]);
  }
  return [...groups].map(([title, day]) => ({
    title,
    ...(note === undefined ? {} : { note: note(day) }),
    rows: day.map((record) => line(record, clock(at(record)))),
  }));
}

/** What each series adds up to in `span` (all of it for null); null when an end of it falls inside a part. */
export function binTotals({ at, to, series }: HistoryBins, span: Span | null): readonly number[] | null {
  const [from, until] = span ?? [at[0] ?? to, to];
  const cuts = (ms: number) => ms > (at[0] ?? to) && ms < to && !at.includes(ms);
  if (cuts(from) || cuts(until)) return null;
  return series.map(({ values }) =>
    values.reduce<number>((sum, value, index) => {
      const start = at[index] ?? to;
      return start >= from && start < until ? sum + (value ?? 0) : sum;
    }, 0),
  );
}

/**
 * How long a bar each time gets, 0 to 1. A full one stands for the longest, but for no more than a few times the usual
 * one: a single slow record must not flatten all the others.
 */
export function tookBar(times: readonly number[]): (ms: number) => number {
  const usual = times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)] ?? 0;
  const full = Math.max(Math.min(Math.max(...times, 0), usual * 5), 1);
  return (ms) => Math.min(ms / full, 1);
}

/** How long something took, short enough for a column of figures: 0.4 秒, 12 秒, 3 分, 5 小时, 2 天. */
export function tookWords(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 9.95) return `${seconds.toFixed(1)} 秒`;
  if (seconds < 59.5) return `${Math.round(seconds)} 秒`;
  if (seconds < 59.5 * 60) return `${Math.round(seconds / 60)} 分`;
  if (seconds < 47.5 * 3600) return `${Math.round(seconds / 3600)} 小时`;
  return `${Math.round(seconds / 86_400)} 天`;
}

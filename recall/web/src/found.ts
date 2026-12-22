/**
 * What a search found, as the charts beside its results draw it (../../docs/design.md §8.5): when the results were last
 * read, by the hour, day, week or month, and the days their list is grouped by. Pure functions. The Worker has no time
 * zone, so its times become the browser's days here.
 */
import type { SearchResult, SearchSummary } from '@ziyixi/proto/recall/ui/v1/page_pb';
import { addDays, dayKey, dayStart, hourStart } from './day.ts';
import { ms } from './format.ts';

/** The longest time drawn by the day, and by the week; past it a column is a month. */
const MOST_DAYS = 45;
const MOST_WEEKS = 26;
const HOURS = 24;

/** One column of time. `after` and `before` narrow the search to it (days, `before` not in it); an hour cannot. */
export interface Bin {
  readonly from: number;
  readonly to: number;
  readonly after?: string;
  readonly before?: string;
}

export interface FoundTimes {
  readonly unit: 'hour' | 'day' | 'week' | 'month';
  readonly bins: readonly Bin[];
  /** Per site of the summary, in its order: how many results each column holds. */
  readonly counts: readonly (readonly number[])[];
}

const dayBin = (after: string, before: string): Bin => ({ from: dayStart(after), to: dayStart(before), after, before });

function daysBetween(first: string, last: string): number {
  return Math.round((dayStart(last) - dayStart(first)) / 86_400_000) + 1;
}

/** `days` days in columns of `size`, the last one whole and the first one with what is left. */
function dayBins(first: string, days: number, size: number): Bin[] {
  const starts = Array.from({ length: days }, (_, day) => day).filter((day) => day === 0 || (days - day) % size === 0);
  return starts.map((day, place) => dayBin(addDays(first, day), addDays(first, starts[place + 1] ?? days)));
}

function monthBins(first: string, last: string): Bin[] {
  const bins: Bin[] = [];
  for (let start = first; start <= last;) {
    const [year = 0, month = 1] = start.split('-').map(Number);
    const next = dayKey(new Date(year, month, 1).getTime());
    bins.push(dayBin(start, next));
    start = next;
  }
  return bins;
}

function binsOf(first: string, last: string): Pick<FoundTimes, 'unit' | 'bins'> {
  const days = daysBetween(first, last);
  if (days <= 1) {
    const bins = Array.from({ length: HOURS }, (_, hour) => ({
      from: hourStart(first, hour),
      to: hourStart(first, hour + 1),
    }));
    return { unit: 'hour', bins };
  }
  if (days <= MOST_DAYS) return { unit: 'day', bins: dayBins(first, days, 1) };
  if (days <= MOST_WEEKS * 7) return { unit: 'week', bins: dayBins(first, days, 7) };
  return { unit: 'month', bins: monthBins(first, last) };
}

/** The searched days (`after`, and `before` not in them; '' for none) or, without them, from the oldest result to today. */
export function foundTimes(
  summary: SearchSummary,
  { after, before }: { readonly after: string; readonly before: string },
  now: number,
): FoundTimes | null {
  const times = summary.sites.map((site) => site.lastVisitTimes.flatMap((time) => ms(time) ?? []));
  const all = times.flat();
  if (all.length === 0) return null;
  const today = dayKey(now);
  const oldest = dayKey(Math.min(...all));
  const last = before === '' ? today : addDays(before, -1);
  const first = after === '' ? oldest : after;
  const { unit, bins } = binsOf(first > last ? last : first, last);
  // A visit that ran past the end of the searched days still belongs to their last column.
  const place = (time: number) =>
    Math.max(
      0,
      bins.findLastIndex((bin) => bin.from <= time),
    );
  const counts = times.map((own) => {
    const values = bins.map(() => 0);
    for (const time of own) values[place(time)] = (values[place(time)] ?? 0) + 1;
    return values;
  });
  return { unit, bins, counts };
}

/** Results in the order given, those of one day together under it; a result without a visit stands under ''. */
export function byDay(results: readonly SearchResult[]): readonly (readonly [day: string, SearchResult[]])[] {
  const days: [string, SearchResult[]][] = [];
  for (const result of results) {
    const at = ms(result.lastVisitTime);
    const day = at === null ? '' : dayKey(at);
    const last = days.at(-1);
    if (last?.[0] === day) last[1].push(result);
    else days.push([day, [result]]);
  }
  return days;
}

/** A page's address as it is read: without its scheme and `www.`, its escapes spelled out. */
export function shownUrl(url: string): string {
  const text = url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

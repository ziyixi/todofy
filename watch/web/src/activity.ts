/**
 * GetActivity's hourly counts as the owner's own days: the values behind the charts of the first page and its windows.
 * Pure functions. The Worker has no time zone, so the hours are added up to the browser's days here.
 */
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { ReadActivity_Method, type Activity } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { Watch_Fetcher, Watch_State, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { watchIdOf } from './format.ts';

const HOUR = 3_600_000;
/** The days the charts show, today the last. */
export const DAYS = 28;

export interface DayCount {
  /** Changes confirmed for the owner. */
  readonly changed: number;
  /** Changes a rule dropped. */
  readonly filtered: number;
  /** Failed checks, and those among them that failed while the page could not be read at all. */
  readonly failed: number;
  readonly broken: number;
}

export interface ReadDays {
  readonly method: ReadActivity_Method;
  /** Per day; null before the checks were counted. */
  readonly checks: readonly (number | null)[];
  readonly failed: readonly (number | null)[];
  /** Per day: the pages that answered, and the milliseconds they took in all. */
  readonly answers: readonly number[];
  readonly took: readonly number[];
}

export interface History {
  /** The local midnight each day began at, oldest first. */
  readonly days: readonly number[];
  /** The first day whose checks were counted (`days.length` when none was). */
  readonly countedFrom: number;
  /** By watch ID; a watch left out was quiet. */
  readonly watches: ReadonlyMap<string, readonly DayCount[]>;
  readonly reads: readonly ReadDays[];
}

/** A quiet day. */
export const NOTHING: DayCount = { changed: 0, filtered: 0, failed: 0, broken: 0 };

/** The local midnights of the last `count` days, today's last (a day of 23 or 25 hours is still one day). */
export function dayStarts(now: number, count = DAYS): number[] {
  const today = new Date(now);
  return Array.from({ length: count }, (_, index) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - (count - 1 - index)).getTime(),
  );
}

/** The day `at` falls on, or -1 before the first one. */
export function dayOf(days: readonly number[], at: number): number {
  return days.findLastIndex((start) => start <= at);
}

/** The end of the last day. */
export function endOfDays(days: readonly number[]): number {
  const last = new Date(days.at(-1) ?? 0);
  return new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime();
}

/** An hourly list added up by day. */
function byDay(counts: readonly number[], dayOfHour: readonly number[], days: number): number[] {
  const sums = Array.from({ length: days }, () => 0);
  counts.forEach((value, hour) => {
    const day = dayOfHour[hour] ?? -1;
    if (day >= 0) sums[day] = (sums[day] ?? 0) + value;
  });
  return sums;
}

function watchDays(activity: Activity, days: readonly number[], start: number): Map<string, DayCount[]> {
  const watches = new Map<string, DayCount[]>();
  for (const { watch, hours } of activity.watches) {
    const counts = days.map(() => NOTHING);
    for (const hour of hours) {
      const day = dayOf(days, start + hour.hourOffset * HOUR);
      const before = counts[day];
      if (before === undefined) continue;
      counts[day] = {
        changed: before.changed + hour.confirmedChangeCount,
        filtered: before.filtered + hour.suppressedChangeCount,
        failed: before.failed + hour.failedCheckCount,
        broken: before.broken + hour.brokenCheckCount,
      };
    }
    watches.set(watchIdOf(watch), counts);
  }
  return watches;
}

export function historyOf(activity: Activity, now: number): History {
  const days = dayStarts(now);
  const start = activity.startTime === undefined ? now : timestampMs(activity.startTime);
  const counted = activity.recordStartTime === undefined ? now : timestampMs(activity.recordStartTime);
  const checked = activity.reads.some((read) => read.checkCounts.some((count) => count > 0));
  const countedFrom = checked ? Math.max(0, dayOf(days, counted)) : days.length;
  const hours = Math.max(0, ...activity.reads.map((read) => read.checkCounts.length));
  const dayOfHour = Array.from({ length: hours }, (_, hour) => dayOf(days, start + hour * HOUR));
  const sums = (counts: readonly number[]) => byDay(counts, dayOfHour, days.length);
  const sinceCounted = (counts: readonly number[]) =>
    sums(counts).map((value, day) => (day < countedFrom ? null : value));
  return {
    days,
    countedFrom,
    watches: watchDays(activity, days, start),
    reads: activity.reads.map((read) => ({
      method: read.method,
      checks: sinceCounted(read.checkCounts),
      failed: sinceCounted(read.failedCheckCounts),
      answers: sums(read.answerCounts),
      took: sums(read.answerDurationMs),
    })),
  };
}

/** A watch's days (all quiet when nothing happened to it). */
export function daysOf(history: History, id: string): readonly DayCount[] {
  return history.watches.get(id) ?? history.days.map(() => NOTHING);
}

/** What every day held over all watches. */
export function dayTotals(history: History): DayCount[] {
  return history.days.map((_, day) => {
    let total = NOTHING;
    for (const counts of history.watches.values()) {
      const one = counts[day] ?? NOTHING;
      total = {
        changed: total.changed + one.changed,
        filtered: total.filtered + one.filtered,
        failed: total.failed + one.failed,
        broken: total.broken + one.broken,
      };
    }
    return total;
  });
}

/** The changes found over all pages, hour by hour from the first day's midnight to the end of the last day. */
export interface ChangeHours {
  readonly at: readonly number[];
  readonly to: number;
  /** Null for an hour that has not come yet. */
  readonly changed: readonly (number | null)[];
  readonly filtered: readonly (number | null)[];
}

export function changeHours(activity: Activity, days: readonly number[], now: number): ChangeHours {
  const from = days[0] ?? now;
  const to = endOfDays(days);
  const start = activity.startTime === undefined ? now : timestampMs(activity.startTime);
  const at = Array.from({ length: Math.round((to - from) / HOUR) }, (_, hour) => from + hour * HOUR);
  const found = at.map((hour) => (hour > now ? null : { changed: 0, filtered: 0 }));
  for (const { hours } of activity.watches) {
    for (const hour of hours) {
      const count = found[Math.floor((start + hour.hourOffset * HOUR - from) / HOUR)];
      if (count === undefined || count === null) continue;
      count.changed += hour.confirmedChangeCount;
      count.filtered += hour.suppressedChangeCount;
    }
  }
  return {
    at,
    to,
    changed: found.map((count) => count?.changed ?? null),
    filtered: found.map((count) => count?.filtered ?? null),
  };
}

/** What was found from `from` to `to`. */
export function changesWithin(
  hours: ChangeHours,
  [from, to]: readonly [number, number],
): Record<'changed' | 'filtered', number> {
  const sum = (counts: readonly (number | null)[]) =>
    counts.reduce<number>((total, count, hour) => {
      const at = hours.at[hour] ?? 0;
      return at >= from && at < to ? total + (count ?? 0) : total;
    }, 0);
  return { changed: sum(hours.changed), filtered: sum(hours.filtered) };
}

/** The checks (or the failed ones) of every way of reading together, by day; null before they were counted. */
export function checkTotals(history: History, which: 'checks' | 'failed'): (number | null)[] {
  return history.days.map((_, day) =>
    day < history.countedFrom ? null : history.reads.reduce((sum, read) => sum + (read[which][day] ?? 0), 0),
  );
}

/** The average seconds an answer took from day `from` to day `to`, or null when nothing answered. */
export function averageSeconds(read: ReadDays, from: number, to = from): number | null {
  const sum = (values: readonly number[]) => values.slice(from, to + 1).reduce((total, value) => total + value, 0);
  const answers = sum(read.answers);
  return answers === 0 ? null : sum(read.took) / answers / 1000;
}

/** The last day on which `counts` holds something to see (a change or a page that could not be read), or -1. */
export function lastActive(counts: readonly DayCount[], from = 0): number {
  const day = counts.findLastIndex((count) => count.changed > 0 || count.broken > 0);
  return day < from ? -1 : day;
}

/**
 * The watches the combined chart draws, at most `limit`: those that changed or could not be read since day `from`, the
 * latest first and the busier first among those of one day, then quiet ones while there is room.
 */
export function chartWatches(history: History, watches: readonly Watch[], limit: number, from = 0): Watch[] {
  const ranked = watches.map((watch) => {
    const counts = daysOf(history, watchIdOf(watch.name));
    const changes = counts.slice(from).reduce((sum, count) => sum + count.changed, 0);
    return { watch, last: lastActive(counts, from), changes, paused: watch.state === Watch_State.PAUSED ? 1 : 0 };
  });
  ranked.sort((a, b) => b.last - a.last || b.changes - a.changes || a.paused - b.paused);
  return ranked.slice(0, limit).map((each) => each.watch);
}

/** How a watch's page is read now. */
export function methodOf(watch: Pick<Watch, 'health' | 'source'>): ReadActivity_Method {
  if (watch.health?.browserRead === true) return ReadActivity_Method.BROWSER;
  return watch.source?.json === undefined ? ReadActivity_Method.DIRECT : ReadActivity_Method.API;
}

/** The minutes between a watch's checks: 0 stands for the default of its fetcher, and the browser reads every 6 hours at most. */
export function intervalOf(watch: Pick<Watch, 'checkIntervalMinutes' | 'fetcher' | 'health'>): number {
  const minutes = watch.checkIntervalMinutes || (watch.fetcher === Watch_Fetcher.BROWSER ? 1440 : 360);
  return watch.health?.browserRead === true ? Math.max(minutes, 360) : minutes;
}

/** How many watches are checked how often, the most often first. */
export function intervalCounts(watches: readonly Watch[]): [minutes: number, count: number][] {
  const counts = new Map<number, number>();
  for (const watch of watches) {
    if (watch.state === Watch_State.PAUSED) continue;
    const minutes = intervalOf(watch);
    counts.set(minutes, (counts.get(minutes) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a - b);
}

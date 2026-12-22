/**
 * GetActivity's hourly focus as the owner's own days and hours: the values behind the charts of 时间线's first screen
 * and its windows (../../docs/design.md §8.4). Pure functions. The Worker has no time zone, so its hours are added up to
 * the browser's days here. A value nobody knows (before the first recorded visit, or not yet lived) is null, never 0.
 */
import type { Activity } from '@ziyixi/proto/recall/ui/v1/activity_pb';
import type { Visit } from '@ziyixi/proto/recall/ui/v1/page_pb';
import { addDays, dayKey, dayStart, hourStart } from './day.ts';
import { ms } from './format.ts';

const HOUR = 3_600_000;
/** The days the charts show, today the last; the heat map shows the last WEEK of them. */
export const DAYS = 14;
export const WEEK = 7;
const HOURS = 24;

/** The focus of one thing (a device, a site), in seconds by the hour since `History.start`. */
export interface Focus {
  readonly name: string;
  readonly seconds: readonly number[];
}

export interface History {
  /** Day keys, oldest first. */
  readonly days: readonly string[];
  /** The instant hour 0 began: the first day's midnight. */
  readonly start: number;
  /** From when the counts hold; null before the first visit. */
  readonly since: number | null;
  readonly now: number;
  readonly all: readonly number[];
  readonly devices: readonly Focus[];
  readonly sites: readonly Focus[];
  readonly recent: readonly Visit[];
}

/** The days the charts show, oldest first. */
export function daysUntil(now: number): string[] {
  const today = dayKey(now);
  return Array.from({ length: DAYS }, (_, index) => addDays(today, index + 1 - DAYS));
}

/** The start GetActivity is asked for. */
export function historyStart(now: number): number {
  return dayStart(daysUntil(now)[0] ?? dayKey(now));
}

/** Devices whose label is another one's too are one line: two browsers on one computer. */
function byLabel(activity: Activity): Focus[] {
  const labels = new Map<string, number[]>();
  for (const { deviceLabel, focusSeconds } of activity.devices) {
    const name = deviceLabel === '' ? '没有名字的设备' : deviceLabel;
    const held = labels.get(name);
    labels.set(name, held === undefined ? [...focusSeconds] : held.map((value, i) => value + (focusSeconds[i] ?? 0)));
  }
  return [...labels].map(([name, seconds]) => ({ name, seconds }));
}

export function historyOf(activity: Activity, now: number): History {
  const all = activity.focusSeconds;
  return {
    days: daysUntil(now),
    start: ms(activity.startTime) ?? historyStart(now),
    since: ms(activity.recordStartTime),
    now,
    all,
    devices: byLabel(activity),
    sites: activity.sites.map(({ site, hours }) => {
      const seconds = all.map(() => 0);
      for (const hour of hours) seconds[hour.hourOffset] = hour.focusSeconds;
      return { name: site, seconds };
    }),
    recent: activity.recentVisits,
  };
}

/** The focus from `from` to `to`, two starts of an hour; null when nothing is known of it. */
function between(history: History, seconds: readonly number[], from: number, to: number): number | null {
  if (history.since === null || to <= history.since || from > history.now) return null;
  const index = (at: number) => Math.max(0, Math.round((at - history.start) / HOUR));
  return seconds.slice(index(from), index(to)).reduce((sum, value) => sum + value, 0);
}

/** The focus of a day. */
export function daySeconds(history: History, day: string, seconds = history.all): number | null {
  return between(history, seconds, dayStart(day), dayStart(addDays(day, 1)));
}

/** The focus of each day, oldest first. */
export function dailySeconds(history: History, seconds = history.all): (number | null)[] {
  return history.days.map((day) => daySeconds(history, day, seconds));
}

/** The focus of a day's 24 hours: an hour a clock change skips is empty, one it repeats adds up. */
export function hourlySeconds(history: History, day: string, seconds = history.all): (number | null)[] {
  return Array.from({ length: HOURS }, (_, hour) =>
    between(history, seconds, hourStart(day, hour), hourStart(day, hour + 1)),
  );
}

/** The sites read on `days`, the longest first. */
export function siteSeconds(
  history: History,
  days: readonly string[],
): { readonly site: string; readonly seconds: number }[] {
  return history.sites
    .map(({ name, seconds }) => ({
      site: name,
      seconds: days.reduce((sum, day) => sum + (daySeconds(history, day, seconds) ?? 0), 0),
    }))
    .filter((each) => each.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds);
}

/** The first days nothing is known of: the page says from when it counts. */
export function countedFrom(history: History): string | null {
  return history.since === null || history.since <= history.start ? null : dayKey(history.since);
}

/** The latest visit of each page, newest first. */
export function recentPages(history: History, limit: number): Visit[] {
  const seen = new Set<string>();
  return history.recent
    .filter((visit) => {
      const page = visit.name.split('/visits/')[0] ?? '';
      if (seen.has(page)) return false;
      seen.add(page);
      return true;
    })
    .slice(0, limit);
}

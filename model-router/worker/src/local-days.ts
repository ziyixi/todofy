/**
 * The days of a reader's time zone, for a query that adds calls up by day: where a stretch of days begins, and as SQL the
 * beginning of the day a call is on. Within the 90 days that are kept, clocks change a few times at most.
 */
import { invalid } from './errors.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** From `since` on, clocks are `ahead` of UTC, both in ms. */
interface Stretch {
  since: number;
  ahead: number;
}

export interface LocalDays {
  /** When the first of the days began. */
  from: number;
  /** SQL for when the day of `started_ms` began, or the clock change on that day it came after. */
  start: string;
}

function clockOf(zone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
  } catch {
    return invalid('INVALID_TIME_ZONE', 'Name a known IANA time zone.');
  }
}

/** `GMT-08:00` as ms; UTC itself reads `GMT`. */
function aheadAt(clock: Intl.DateTimeFormat, ms: number): number {
  const name = clock.formatToParts(ms).find(({ type }) => type === 'timeZoneName')?.value ?? '';
  const [, sign, hours, minutes] = /^GMT([+-])(\d{2}):(\d{2})/.exec(name) ?? [];
  if (sign === undefined) return 0;
  return (sign === '-' ? -1 : 1) * (Number(hours) * HOUR + Number(minutes) * 60_000);
}

/** The offsets between the two moments, looked up by day and, on a day they change, by the hour. */
function stretches(clock: Intl.DateTimeFormat, from: number, to: number): Stretch[] {
  const found: Stretch[] = [{ since: from, ahead: aheadAt(clock, from) }];
  for (let day = from; day < to; day += DAY) {
    if (aheadAt(clock, day + DAY) === found.at(-1)?.ahead) continue;
    for (let hour = Math.ceil(day / HOUR) * HOUR; hour <= day + DAY; hour += HOUR) {
      const ahead = aheadAt(clock, hour);
      if (ahead !== found.at(-1)?.ahead) found.push({ since: hour, ahead });
    }
  }
  return found;
}

/** The last `days` days of `zone` (UTC when empty), the one `now` is on included. */
export function localDays(zone: string, days: number, now: number): LocalDays {
  const clock = clockOf(zone || 'UTC');
  const today = Math.floor((now + aheadAt(clock, now)) / DAY);
  const midnight = (today - days + 1) * DAY;
  const from = midnight - aheadAt(clock, midnight - aheadAt(clock, midnight));
  const [first, ...later] = stretches(clock, from, now);
  const ahead = later.reduce(
    (sql, each) => `CASE WHEN started_ms >= ${String(each.since)} THEN ${String(each.ahead)} ELSE ${sql} END`,
    String(first?.ahead ?? 0),
  );
  return { from, start: `((started_ms + (${ahead})) / ${String(DAY)}) * ${String(DAY)} - (${ahead})` };
}

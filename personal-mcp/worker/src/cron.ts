/**
 * When a scheduled task is due: a five-field cron expression read in its IANA zone (croner), as instants; or one time
 * alone (`onceAt`), which its cron only writes down.
 */
import { Cron } from 'croner';

export interface Schedule {
  readonly cron: string;
  readonly zone: string;
  /** The one time it is due, for a reminder. */
  readonly once?: number | undefined;
}

/** Where the owner lives: the zone of a day or a time that names none. */
export const OWNER_TIME_ZONE = 'America/Los_Angeles';
/** Due times one read walks at most: an hourly task's month. */
export const DUE_TIMES_MAX = 750;
const PREFIX = /^CRON_TZ=(\S+)\s+/;
const jobs = new Map<string, Cron>();

function job({ cron, zone }: Schedule): Cron {
  const key = `${zone} ${cron}`;
  let found = jobs.get(key);
  if (found === undefined) {
    found = new Cron(cron, { timezone: zone, mode: '5-part' });
    jobs.set(key, found);
  }
  return found;
}

/** `CRON_TZ=<zone> <five fields>`, or five fields in UTC; null when it is not one, or is never due. */
export function parseSchedule(expression: string): Schedule | null {
  const zone = PREFIX.exec(expression)?.[1] ?? 'UTC';
  const schedule = { cron: expression.replace(PREFIX, '').trim().split(/\s+/).join(' '), zone };
  try {
    return nextDue(schedule, 0) === null ? null : schedule;
  } catch {
    return null;
  }
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A Sunday, from which a cron's fields are read in UTC: there no change of clocks moves or drops a time. */
export const SUNDAY = Date.UTC(2023, 0, 1);
/** With a leap day, so that every distance between two dates comes up. */
const TWO_YEARS_MS = 731 * DAY_MS;
const WEEK_DAYS = 7;
const gaps = new Map<string, number>();

/** The whole minute at or after `at`, once, with that minute as a cron in `zone`. */
export function onceAt(at: number, zone = OWNER_TIME_ZONE): Schedule {
  const once = Math.ceil(at / MINUTE_MS) * MINUTE_MS;
  const { minute, hour, day, month } = localTime(once, zone);
  return { cron: `${minute} ${hour} ${day} ${month} *`, zone, once };
}

/** The date and clock time of `at` in `zone`. */
export function localTime(at: number, zone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute') };
}

/** Its five fields, with a name such as @daily written out. */
export const fieldsOf = (schedule: Schedule): string[] => (job(schedule).getPattern() ?? '').split(' ');

/** The first due time after `after`. */
export function nextDue(schedule: Schedule, after: number): number | null {
  if (schedule.once !== undefined) return schedule.once > after ? schedule.once : null;
  return job(schedule).nextRun(new Date(after))?.valueOf() ?? null;
}

/** The last due time at or before `until`. */
export function lastDue(schedule: Schedule, until: number): number | null {
  if (schedule.once !== undefined) return schedule.once <= until ? schedule.once : null;
  return (
    job(schedule)
      .previousRuns(1, new Date(until + 1))[0]
      ?.valueOf() ?? null
  );
}

/** The due times after `after` and at or before `until`, oldest first; past DUE_TIMES_MAX of them, the newest. */
export function dueBetween(schedule: Schedule, after: number, until: number): number[] {
  const times: number[] = [];
  for (let at = lastDue(schedule, until); at !== null && at > after; at = lastDue(schedule, at - 1)) {
    times.push(at);
    if (times.length === DUE_TIMES_MAX) break;
  }
  return times.reverse();
}

/** The fewest days from one date of `schedule` to the next, whatever its time of day: 7 for a week or longer. */
export function fewestDays(schedule: Schedule): number {
  const [, , date = '*', month = '*', weekday = '*'] = fieldsOf(schedule);
  const dates: Schedule = { cron: `0 0 ${date} ${month} ${weekday}`, zone: 'UTC' };
  const known = gaps.get(dates.cron);
  if (known !== undefined) return known;
  let fewest = WEEK_DAYS;
  let last = nextDue(dates, SUNDAY - 1);
  while (last !== null && last < SUNDAY + TWO_YEARS_MS && fewest > 1) {
    const next = nextDue(dates, last);
    if (next !== null) fewest = Math.min(fewest, (next - last) / DAY_MS);
    last = next;
  }
  gaps.set(dates.cron, fewest);
  return fewest;
}

/** Whether it comes on one day after another, such as daily or from Monday to Friday. */
export const comesDaily = (schedule: Schedule): boolean => schedule.once === undefined && fewestDays(schedule) === 1;

const clockMinute = (at: number, zone: string): number => {
  const { hour, minute } = localTime(at, zone);
  return hour * 60 + minute;
};

/** The clock times it is due at next in `zone`, as minutes of the day, in the order they come. */
export function clockMinutes(schedule: Schedule, zone: string, after: number): number[] {
  // The same times come on each of its days, so one that is there already ends the round.
  const own = new Set<number>();
  const times = new Set<number>();
  for (let at = nextDue(schedule, after); at !== null; at = nextDue(schedule, at)) {
    const time = clockMinute(at, schedule.zone);
    if (own.has(time)) break;
    own.add(time);
    times.add(clockMinute(at, zone));
  }
  return [...times];
}

/**
 * `minutes` after `at`, and longer by the hour that is lived twice where the clocks of `zone` are set back meanwhile, so
 * that a day and an hour always reaches the same time of the next day.
 */
export function clockLater(at: number, minutes: number, zone: string): number {
  const offset = (time: number): number => {
    const { year, month, day, hour, minute } = localTime(time, zone);
    return Date.UTC(year, month - 1, day, hour, minute) - Math.floor(time / MINUTE_MS) * MINUTE_MS;
  };
  const later = at + minutes * MINUTE_MS;
  return later + Math.max(0, offset(at) - offset(later));
}

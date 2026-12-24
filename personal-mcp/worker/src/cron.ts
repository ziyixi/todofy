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

/** Its due times after `after`, one for each clock time it comes at. */
export function nextRound(schedule: Schedule, after: number): number[] {
  // The same times come on each of its days, so one that is there already ends the round.
  const clock = new Set<string>();
  const round: number[] = [];
  for (let at = nextDue(schedule, after); at !== null; at = nextDue(schedule, at)) {
    const { hour, minute } = localTime(at, schedule.zone);
    if (clock.has(`${hour}:${minute}`)) break;
    clock.add(`${hour}:${minute}`);
    round.push(at);
  }
  return round;
}

/** Midnight in `zone`, `days` days after the one that begins the day of `at`. */
export function midnightAfter(at: number, zone: string, days = 1): number {
  let midnight = at;
  for (let day = 0; day < days; day += 1) midnight = nextDue({ cron: '0 0 * * *', zone }, midnight) ?? midnight;
  return midnight;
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

/**
 * The alarms an assistant's scheduler needs (docs/assistant-switch.md). The registry knows what is due when, and
 * `schedule_next` hands it out. Each alarm carries the channel it wakes, so tasks can share an alarm within that
 * channel without sending one channel's work to another. A missed run waits for the next alarm of its channel: where
 * none rings while it is still worth making up, one more alarm is asked for (`make_up`), silent when nothing was missed.
 *
 * A channel with fixed times (slots.ts) has none of this: one alarm rings at each of them every day, whatever its tasks.
 */
import { dueBetween, fieldsOf, nextDue, nextRound, type Schedule } from './cron.ts';
import { RUNNING_MS } from './schedules.ts';
import { clockText, doneAt, SLOT_ZONE } from './slots.ts';

const MINUTE = 60_000;
const DAY_MINUTES = 24 * 60;
const WEEK_DAYS = 7;
const WEEK_MINUTES = WEEK_DAYS * DAY_MINUTES;
const DAY_MS = DAY_MINUTES * MINUTE;
/** A Sunday, from which a cron's fields are read in UTC: there no change of clocks moves or drops a time. */
const SUNDAY = Date.UTC(2023, 0, 1);
/** With a leap day, so that every distance between two dates comes up. */
const TWO_YEARS_MS = 731 * DAY_MS;
/** Tasks due within this many minutes of the first one share the alarm of the last of them. */
export const SHARED_MINUTES = 10;
/** A run that was cut off counts as unfinished only after this, so an earlier alarm finds nothing to make up. */
const SILENT_MINUTES = RUNNING_MS / MINUTE;
/** An alarm may ring this much too early or too late. */
export const DRIFT_MINUTES = 5;
/** An alarm for missed runs rings this long after their time. */
export const MAKE_UP_MINUTES = 120;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Names the tool, not the connection: a client may call the connection anything, and nobody is there to tell it. */
export const nextCall = (channel?: string): string => `schedule_next(${JSON.stringify({ channel })})`;

export function alarmPrompt(channel?: string): string {
  const call = nextCall(channel);
  return `这是我的定时闹钟。按工具名找到并调用 ${call}，照返回的 instructions 做这一件。做完再调用 ${call}，每次都用相同的参数。task 为 null 时按这一次返回的 instructions 收尾，要求静默就什么都不要说。找不到或调用不了这个工具时只说一句「读不到个人云，定时任务这次没做」。`;
}

export const ALARM_PROMPT = alarmPrompt();

export interface AlarmTask {
  task: string;
  schedule: Schedule;
  channel?: string | undefined;
  /** When a reminder was set, so an earlier alarm cannot represent it. */
  earliest?: number | undefined;
  /** How long after its time a missed run is still worth making up; left out when it is never made up. */
  valid_minutes?: number | undefined;
  /** A reminder set for so soon that its alarm, which may ring early, may find that it is not to be told yet. */
  soon?: boolean | undefined;
}

export interface Alarm {
  channel?: string | undefined;
  /** HH:MM in `time_zone`. */
  time: string;
  time_zone: string;
  /** `daily`, or the weekdays it is needed on. */
  days: 'daily' | string[];
  tasks: string[];
  /** Only there for runs of `tasks` that were missed. */
  make_up?: true;
}

/** A clock time in one channel and zone. */
interface Time {
  channel: string | undefined;
  zone: string;
  /** Of the day. */
  minute: number;
}
/** A time a task is due at, with the weekdays (0 is Sunday) and for how long after it the run is worth making up. */
interface Need extends Time {
  task: string;
  days: ReadonlyMap<number, number>;
}
/** A time an alarm rings at. */
interface Ring extends Time {
  days: Set<number>;
  tasks: Set<string>;
}
interface RegularRing extends Ring {
  needs: Need[];
}

/** The minutes after SUNDAY's start at which `cron` is due within `days` days. */
const minutesOf = (cron: string, days: number): number[] =>
  dueBetween({ cron, zone: 'UTC' }, SUNDAY - 1, SUNDAY + days * DAY_MS - 1).map((at) => (at - SUNDAY) / MINUTE);

/** The fewest days from one date of `cron` to the next; no run is worth making up for more than a week. */
function fewestDays(cron: string): number {
  const dates: Schedule = { cron, zone: 'UTC' };
  let fewest = WEEK_DAYS;
  let last = nextDue(dates, SUNDAY - 1);
  while (last !== null && last < SUNDAY + TWO_YEARS_MS && fewest > 1) {
    const next = nextDue(dates, last);
    if (next !== null) fewest = Math.min(fewest, (next - last) / DAY_MS);
    last = next;
  }
  return fewest;
}

/** Each clock time a task is due at. One that comes on no fixed weekday, such as a monthly one, may come on any. */
function needs({ task, schedule, channel, valid_minutes = 0 }: AlarmTask): Need[] {
  const [minute = '*', hour = '*', date = '*', month = '*', weekday = '*'] = fieldsOf(schedule);
  const minutes = minutesOf(`${minute} 0 * * *`, 1);
  const times = minutesOf(`0 ${hour} * * *`, 1).flatMap((start) => minutes.map((past) => start + past));
  const fixed = date === '*' && !/[#L]/i.test(weekday);
  const days = fixed
    ? minutesOf(`0 0 * * ${weekday}`, WEEK_DAYS).map((start) => start / DAY_MINUTES)
    : [...WEEKDAYS.keys()];
  const fewest = fixed ? null : fewestDays(`0 0 ${date} ${month} ${weekday}`);
  /** How many days on the task comes next, by day. */
  const waits = days.map(
    (day, index) => [day, fewest ?? (days[index + 1] ?? (days[0] ?? 0) + WEEK_DAYS) - day] as const,
  );
  return times.map((time, index) => {
    const rooms = waits.map(([day, wait]) => {
      // A run is never made up past the task's next time.
      const next = times[index + 1] ?? (times[0] ?? 0) + wait * DAY_MINUTES;
      return [day, Math.min(valid_minutes, next - time)] as const;
    });
    return { task, channel, zone: schedule.zone, minute: time, days: new Map(rooms) };
  });
}

const byPlace = (a: Time, b: Time): number =>
  (a.channel ?? '').localeCompare(b.channel ?? '') || a.zone.localeCompare(b.zone) || a.minute - b.minute;
const samePlace = (a: Time, b: Time): boolean => a.channel === b.channel && a.zone === b.zone;

/** The fewest alarms at which each task is handed out within SHARED_MINUTES of its time, from needs in order. */
function regularRings(all: readonly Need[]): RegularRing[] {
  const rings: RegularRing[] = [];
  for (const need of all) {
    const ring = rings.at(-1);
    const first = ring?.needs[0];
    if (ring && first && samePlace(first, need) && need.minute - first.minute <= SHARED_MINUTES) {
      ring.minute = need.minute;
      ring.needs.push(need);
      ring.tasks.add(need.task);
      for (const day of need.days.keys()) ring.days.add(day);
    } else {
      const { channel, zone, minute, days, task } = need;
      rings.push({ channel, zone, minute, days: new Set(days.keys()), tasks: new Set([task]), needs: [need] });
    }
  }
  return rings;
}

/** Whether `ring` comes more than `after` and less than `before` minutes past the minute `from` of the week. */
function comesWithin(ring: Ring, from: number, after: number, before: number): boolean {
  return [...ring.days].some((day) => {
    const wait = (day * DAY_MINUTES + ring.minute - from + WEEK_MINUTES) % WEEK_MINUTES;
    return wait > after && wait < before;
  });
}

/** The ring of `rings` in the place of `need` at the minute `at` of the week, added where there is none. */
function ringAt(rings: Ring[], need: Need, at: number): Ring {
  const minute = at % DAY_MINUTES;
  let ring = rings.find((other) => samePlace(other, need) && other.minute === minute);
  if (ring === undefined) {
    ring = { channel: need.channel, zone: need.zone, minute, days: new Set(), tasks: new Set() };
    rings.push(ring);
  }
  ring.days.add((at - minute) / DAY_MINUTES);
  return ring;
}

/**
 * The alarms that only pick up missed runs: one for each due time after which no other alarm of the channel comes late
 * enough to find a run that was cut off, and early enough for it to be still worth doing. It rings MAKE_UP_MINUTES
 * after that time, or halfway through what is left where the run is not worth making up for that long.
 */
function makeUpRings(regular: readonly RegularRing[]): Ring[] {
  const rings: Ring[] = [];
  for (const { minute, needs: met } of regular)
    for (const need of met) {
      const silent = minute - need.minute + SILENT_MINUTES;
      for (const [day, room] of need.days) {
        const from = day * DAY_MINUTES + need.minute;
        const delay = room > MAKE_UP_MINUTES ? MAKE_UP_MINUTES : Math.floor((silent + room) / 2);
        const helps = (ring: Ring): boolean => samePlace(ring, need) && comesWithin(ring, from, silent, room);
        if (delay <= silent || regular.some(helps)) continue;
        const ring = rings.find(helps) ?? ringAt(rings, need, (from + delay) % WEEK_MINUTES);
        ring.tasks.add(need.task);
      }
    }
  return rings.sort(byPlace);
}

const alarmOf = ({ channel, zone, minute, days, tasks }: Ring): Alarm => ({
  channel,
  time: clockText(minute),
  time_zone: zone,
  days: days.size === WEEKDAYS.length ? 'daily' : WEEKDAYS.filter((_, day) => days.has(day)),
  tasks: [...tasks].sort(),
});

/** One alarm at each of the fixed times, every day, with those of `tasks` it hands out on the days they come. */
export function fixedAlarms(
  slots: readonly { channel?: string | undefined; times: readonly string[] }[],
  tasks: readonly AlarmTask[],
  now: number,
): Alarm[] {
  return slots.flatMap(({ channel, times }) => {
    const met = tasks
      .filter((task) => task.channel === channel)
      .flatMap(({ task, schedule, earliest }) =>
        nextRound(schedule, now).map((due) => ({ task, time: doneAt(times, due, earliest) })),
      );
    return times.map((time) => ({
      channel,
      time,
      time_zone: SLOT_ZONE,
      days: 'daily' as const,
      tasks: [...new Set(met.filter((one) => one.time === time).map(({ task }) => task))].sort(),
    }));
  });
}

/** `alarm`, which rings every day whatever is asked for here, as a ring that a need near it can share. */
function fixedRing({ channel, time, time_zone, tasks }: Alarm): RegularRing {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  const days = new Set(WEEKDAYS.keys());
  return { channel, zone: time_zone, minute: hour * 60 + minute, days, tasks: new Set(tasks), needs: [] };
}

/** Leaves the needs that none of `rings` meets within SHARED_MINUTES of their time; the others join theirs. */
function unmet(all: readonly Need[], rings: readonly RegularRing[]): Need[] {
  return all.filter((need) => {
    const ring = rings.find(
      ({ minute, ...place }) =>
        samePlace({ ...place, minute }, need) && minute >= need.minute && minute - need.minute <= SHARED_MINUTES,
    );
    ring?.needs.push(need);
    ring?.tasks.add(need.task);
    return ring === undefined;
  });
}

/**
 * The fewest alarms at which each of `tasks` is handed out within SHARED_MINUTES of its time in its channel and zone,
 * and after them those for missed runs: an assistant that can set only some sets the first ones. `fixed` ring anyway and
 * come first.
 */
export function alarmsFor(tasks: readonly AlarmTask[], fixed: readonly Alarm[] = []): Alarm[] {
  const rings = fixed.map(fixedRing);
  const regular = [...rings, ...regularRings(unmet(tasks.flatMap(needs).sort(byPlace), rings))];
  const makeUp = makeUpRings(regular).map((ring) => ({ ...alarmOf(ring), make_up: true as const }));
  return [...regular.map(alarmOf), ...makeUp];
}

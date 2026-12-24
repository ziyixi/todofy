/**
 * The alarms an assistant's scheduler needs (docs/assistant-switch.md). The registry knows what is due when, and
 * `schedule_next` hands it out. Each alarm carries the channel it wakes, so tasks can share an alarm within that
 * channel without sending one channel's work to another. A missed run waits for the next alarm of its channel: where
 * none rings while it is still worth making up, one more alarm is asked for (`make_up`), silent when nothing was missed.
 */
import { dueBetween, nextDue, type Schedule } from './cron.ts';
import { RUNNING_MS } from './schedules.ts';

const MINUTE = 60_000;
const DAY_MINUTES = 24 * 60;
const WEEK_MINUTES = 7 * DAY_MINUTES;
/** Whole weeks, so that every weekday comes equally often. */
const WEEKS = 4;
/** An hour more, so that a change of clocks takes none of them away. */
const SPAN_MS = (WEEKS * WEEK_MINUTES + 60) * MINUTE;
/** Tasks due within this many minutes of the first one share the alarm of the last of them. */
export const SHARED_MINUTES = 10;
/** A run that was cut off counts as unfinished only after this, so an earlier alarm finds nothing to make up. */
const SILENT_MINUTES = RUNNING_MS / MINUTE;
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
  /** How long after its time a missed run is still worth making up; left out when it is never made up. */
  valid_minutes?: number | undefined;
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

/** A clock time in one channel and zone, on some weekdays (0 is Sunday). */
interface Time {
  channel: string | undefined;
  zone: string;
  /** Of the day. */
  minute: number;
  days: Set<number>;
}
/** A time a task is due at, and for how many minutes after it the run is still worth making up. */
interface Need extends Time {
  task: string;
  room: number;
}
/** A time an alarm rings at. */
interface Ring extends Time {
  tasks: Set<string>;
}
interface RegularRing extends Ring {
  needs: Need[];
}

/** Each clock time a task is due at. One that comes on no fixed weekday, such as a monthly one, may come on any. */
function needs({ task, schedule, channel, valid_minutes = 0 }: AlarmTask, now: number): Need[] {
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: schedule.zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const times = dueBetween(schedule, now, now + SPAN_MS);
  if (times.length === 0) {
    // One that is not due for a while, such as a yearly one, needs its alarm by then all the same.
    const next = nextDue(schedule, now);
    if (next !== null) times.push(next);
  }
  const found = new Map<number, { count: Map<number, number>; room: number }>();
  for (const [index, at] of times.entries()) {
    const parts = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, value]));
    const minute = Number(parts['hour']) * 60 + Number(parts['minute']);
    const day = WEEKDAYS.indexOf(parts['weekday'] ?? '');
    const known = found.get(minute) ?? { count: new Map<number, number>(), room: valid_minutes };
    known.count.set(day, (known.count.get(day) ?? 0) + 1);
    // A run is never made up past the task's next time.
    const until = times[index + 1] ?? nextDue(schedule, at) ?? Number.POSITIVE_INFINITY;
    known.room = Math.min(known.room, (until - at) / MINUTE);
    found.set(minute, known);
  }
  return [...found].map(([minute, { count, room }]) => {
    const fixed = [...count.values()].every((weeks) => weeks >= WEEKS);
    return { task, channel, zone: schedule.zone, minute, room, days: new Set(fixed ? count.keys() : WEEKDAYS.keys()) };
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
      for (const day of need.days) ring.days.add(day);
    } else {
      const { channel, zone, minute, days, task } = need;
      rings.push({ channel, zone, minute, days: new Set(days), tasks: new Set([task]), needs: [need] });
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
      const delay = need.room > MAKE_UP_MINUTES ? MAKE_UP_MINUTES : Math.floor((silent + need.room) / 2);
      if (delay <= silent) continue;
      for (const day of need.days) {
        const from = day * DAY_MINUTES + need.minute;
        const helps = (ring: Ring): boolean => samePlace(ring, need) && comesWithin(ring, from, silent, need.room);
        if (regular.some(helps)) continue;
        const ring = rings.find(helps) ?? ringAt(rings, need, (from + delay) % WEEK_MINUTES);
        ring.tasks.add(need.task);
      }
    }
  return rings.sort(byPlace);
}

const clockTime = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

const alarmOf = ({ channel, zone, minute, days, tasks }: Ring): Alarm => ({
  channel,
  time: clockTime(minute),
  time_zone: zone,
  days: days.size === WEEKDAYS.length ? 'daily' : WEEKDAYS.filter((_, day) => days.has(day)),
  tasks: [...tasks].sort(),
});

/**
 * The fewest alarms at which each of `tasks` is handed out within SHARED_MINUTES of its time in its channel and zone,
 * and after them those for missed runs: an assistant that can set only some sets the first ones.
 */
export function alarmsFor(tasks: readonly AlarmTask[], now: number): Alarm[] {
  const regular = regularRings(tasks.flatMap((task) => needs(task, now)).sort(byPlace));
  const makeUp = makeUpRings(regular).map((ring) => ({ ...alarmOf(ring), make_up: true as const }));
  return [...regular.map(alarmOf), ...makeUp];
}

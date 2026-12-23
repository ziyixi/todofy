/**
 * The alarms an assistant's scheduler needs (docs/assistant-switch.md). The registry knows what is due when, and
 * `schedule_next` hands it out, so a scheduler holds no task: it only has to wake the assistant at these times, with one
 * prompt that never changes. That fits a vendor that allows a handful of scheduled tasks, and a changed task needs no
 * change there.
 */
import { dueBetween, type Schedule } from './cron.ts';

const MINUTE = 60_000;
/** Whole weeks, so that every weekday comes equally often. */
const WEEKS = 4;
const SPAN_MS = WEEKS * 7 * 24 * 60 * MINUTE;
/** Tasks due within this many minutes of the first one share the alarm of the last of them. */
export const SHARED_MINUTES = 10;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Names the tool, not the connection: a client may call the connection anything, and nobody is there to tell it. */
export const ALARM_PROMPT =
  '这是我的定时闹钟。调用我的个人云连接里的工具 schedule_next（连接叫什么名字都行，认这个工具名），照返回的 instructions 做这一件；做完再调用一次，直到 task 是 null 就结束。没有要说的就什么都不要说。找不到或调用不了这个工具时只说一句「读不到个人云，定时任务这次没做」。';

export interface Alarm {
  /** HH:MM in `time_zone`. */
  time: string;
  time_zone: string;
  /** `daily`, or the weekdays it is needed on. */
  days: 'daily' | string[];
  tasks: string[];
}

interface Need {
  minute: number;
  zone: string;
  days: Map<string, number>;
  task: string;
}

/** Each clock time a task is due at, with how often each weekday comes in the span. */
function needs(task: string, schedule: Schedule, now: number): Need[] {
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: schedule.zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const found = new Map<number, Need>();
  for (const at of dueBetween(schedule, now, now + SPAN_MS)) {
    const parts = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, value]));
    const minute = Number(parts['hour']) * 60 + Number(parts['minute']);
    const need = found.get(minute) ?? { minute, zone: schedule.zone, days: new Map<string, number>(), task };
    const day = parts['weekday'] ?? '';
    need.days.set(day, (need.days.get(day) ?? 0) + 1);
    found.set(minute, need);
  }
  return [...found.values()];
}

/** The weekdays the needs come on; `daily` when that is every one, or when one comes on no fixed weekday. */
function daysOf(group: readonly Need[]): Alarm['days'] {
  if (group.some(({ days }) => [...days.values()].some((times) => times < WEEKS))) return 'daily';
  const days = WEEKDAYS.filter((day) => group.some((need) => need.days.has(day)));
  return days.length === WEEKDAYS.length ? 'daily' : days;
}

const clockTime = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The fewest alarms at which each of `tasks` is handed out within SHARED_MINUTES of its time, the earliest first. */
export function alarmsFor(tasks: readonly { task: string; schedule: Schedule }[], now: number): Alarm[] {
  const all = tasks
    .flatMap(({ task, schedule }) => needs(task, schedule, now))
    .sort((a, b) => a.zone.localeCompare(b.zone) || a.minute - b.minute);
  const groups: Need[][] = [];
  for (const need of all) {
    const group = groups.at(-1);
    const first = group?.[0];
    if (group !== undefined && first?.zone === need.zone && need.minute - first.minute <= SHARED_MINUTES)
      group.push(need);
    else groups.push([need]);
  }
  return groups.map((group) => ({
    time: clockTime(Math.max(...group.map(({ minute }) => minute))),
    time_zone: group[0]?.zone ?? 'UTC',
    days: daysOf(group),
    tasks: [...new Set(group.map(({ task }) => task))].sort(),
  }));
}

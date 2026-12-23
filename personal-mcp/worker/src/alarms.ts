/**
 * The alarms an assistant's scheduler needs (docs/assistant-switch.md). The registry knows what is due when, and
 * `schedule_next` hands it out. Each alarm carries the channel it wakes, so tasks can share an alarm within that
 * channel without sending one channel's work to another.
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
export const nextCall = (channel?: string): string => `schedule_next(${JSON.stringify({ channel })})`;

export function alarmPrompt(channel?: string): string {
  const call = nextCall(channel);
  return `这是我的定时闹钟。按工具名找到并调用 ${call}，照返回的 instructions 做这一件。做完再调用 ${call}，每次都用相同的参数。task 为 null 时按这一次返回的 instructions 收尾，要求静默就什么都不要说。找不到或调用不了这个工具时只说一句「读不到个人云，定时任务这次没做」。`;
}

export const ALARM_PROMPT = alarmPrompt();

export interface Alarm {
  channel?: string | undefined;
  /** HH:MM in `time_zone`. */
  time: string;
  time_zone: string;
  /** `daily`, or the weekdays it is needed on. */
  days: 'daily' | string[];
  tasks: string[];
}

interface Need {
  channel?: string | undefined;
  minute: number;
  zone: string;
  days: Map<string, number>;
  task: string;
}

/** Each clock time a task is due at, with how often each weekday comes in the span. */
function needs(task: string, schedule: Schedule, now: number, channel?: string): Need[] {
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
    const need = found.get(minute) ?? { minute, channel, zone: schedule.zone, days: new Map<string, number>(), task };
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

/** The fewest alarms at which each of `tasks` is handed out within SHARED_MINUTES of its time in its channel and zone. */
export function alarmsFor(
  tasks: readonly { task: string; schedule: Schedule; channel?: string }[],
  now: number,
): Alarm[] {
  const all = tasks
    .flatMap(({ task, schedule, channel }) => needs(task, schedule, now, channel))
    .sort(
      (a, b) => (a.channel ?? '').localeCompare(b.channel ?? '') || a.zone.localeCompare(b.zone) || a.minute - b.minute,
    );
  const groups: Need[][] = [];
  for (const need of all) {
    const group = groups.at(-1);
    const first = group?.[0];
    if (
      group !== undefined &&
      first?.zone === need.zone &&
      first.channel === need.channel &&
      need.minute - first.minute <= SHARED_MINUTES
    )
      group.push(need);
    else groups.push([need]);
  }
  return groups.map((group) => ({
    channel: group[0]?.channel,
    time: clockTime(Math.max(...group.map(({ minute }) => minute))),
    time_zone: group[0]?.zone ?? 'UTC',
    days: daysOf(group),
    tasks: [...new Set(group.map(({ task }) => task))].sort(),
  }));
}

/**
 * What a task that comes once needs beside one that comes again (docs/assistant-records.md "A reminder"): an alarm for
 * its one day, words to go by when only its name was given, and room for the next one once it is over.
 */
import { type Alarm, type AlarmTask, DRIFT_MINUTES, MAKE_UP_MINUTES } from './alarms.ts';
import { localTime, nextDue } from './cron.ts';
import type { AssistantRecordStores } from './schedule-tools.ts';
import { EARLY_MS, type RegisteredTask, RUNNING_MS, type StartAnswer } from './schedules.ts';

const MINUTE = 60_000;
/** A missed reminder waits this long for another alarm of its channel; past that it gets one of its own. */
const SOON_MS = 6 * 60 * MINUTE;
/** From setting an alarm to its ring, where one is asked for at once. */
const SETTING_MS = 10 * MINUTE;

/** An alarm that rings once. */
export interface OnceAlarm {
  channel?: string | undefined;
  /** The instant, in UTC; `date` and `time` are the same one in `time_zone`. */
  at: string;
  date: string;
  time: string;
  time_zone: string;
  tasks: string[];
  /** Only there for a reminder that was missed. */
  make_up?: true;
}

interface Ring {
  channel: string | undefined;
  zone: string;
  at: number;
  tasks: string[];
}

const two = (value: number): string => String(value).padStart(2, '0');

function alarmOf({ channel, zone, at, tasks }: Ring): OnceAlarm {
  const { year, month, day, hour, minute } = localTime(at, zone);
  return {
    channel,
    at: new Date(at).toISOString(),
    date: `${year}-${two(month)}-${two(day)}`,
    time: `${two(hour)}:${two(minute)}`,
    time_zone: zone,
    tasks: tasks.sort(),
  };
}

/** When `alarm` rings for the first time after `after`. */
function nextRing({ time, time_zone, days }: Alarm, after: number): number {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  const weekdays = days === 'daily' ? '*' : days.join(',');
  return nextDue({ cron: `${minute} ${hour} * * ${weekdays}`, zone: time_zone }, after) ?? Number.POSITIVE_INFINITY;
}

/** The ring of `channel` at `at`, added where there is none. */
function ringAt(rings: Ring[], { channel, schedule }: AlarmTask, at: number): Ring {
  let ring = rings.find((other) => other.channel === channel && other.at === at);
  if (ring === undefined) {
    ring = { channel, zone: schedule.zone, at, tasks: [] };
    rings.push(ring);
  }
  return ring;
}

/**
 * When a reminder that was missed at `at` is made up: at any alarm of its channel between `from` and `until`, else at one
 * of its own, `late`. Once that time has passed too, a reminder still to be told waits for the next alarm in time, and gets
 * its own at once where there is none.
 */
function makeUpOf(at: number, valid_minutes: number, now: number): { from: number; until: number; late: number } {
  // An earlier alarm finds nothing: a run that was cut off counts as unfinished only then.
  const first = at + RUNNING_MS;
  const end = at + valid_minutes * MINUTE;
  const soon = Math.min(end, at + SOON_MS);
  const late = Math.min(at + MAKE_UP_MINUTES * MINUTE, Math.floor((first + soon) / 2 / MINUTE) * MINUTE);
  return late > now
    ? { from: Math.max(first, now), until: soon, late }
    : { from: Math.max(first, now), until: end, late: Math.ceil((now + SETTING_MS) / MINUTE) * MINUTE };
}

/**
 * The alarms still to be set for `reminders`, each at its time, and one more after it for a missed one where no other
 * alarm of its channel (`others` are those that come again) rings soon after. Its own is not named again once it has rung.
 * One set for a few minutes on has another right after its time, for its own may ring too early to tell it.
 */
export function reminderAlarms(
  reminders: readonly AlarmTask[],
  others: readonly Alarm[],
  now: number,
): { alarms: OnceAlarm[]; make_up: OnceAlarm[] } {
  const rings: Ring[] = [];
  const again: Ring[] = [];
  const inOrder = reminders.toSorted((a, b) => (a.schedule.once ?? 0) - (b.schedule.once ?? 0));
  for (const reminder of inOrder) {
    const at = reminder.schedule.once ?? 0;
    if (at > now) ringAt(rings, reminder, at).tasks.push(reminder.task);
    const spare = at + DRIFT_MINUTES * MINUTE;
    if (reminder.soon && spare > now) ringAt(again, reminder, spare).tasks.push(reminder.task);
  }
  for (const reminder of inOrder) {
    const { from, until, late } = makeUpOf(reminder.schedule.once ?? 0, reminder.valid_minutes ?? 0, now);
    const helps = (ring: Ring): boolean => ring.channel === reminder.channel && ring.at > from && ring.at < until;
    if (rings.some(helps)) continue;
    if (others.some((alarm) => alarm.channel === reminder.channel && nextRing(alarm, from) < until)) continue;
    const ring = again.find(helps) ?? (late > from && late < until ? ringAt(again, reminder, late) : undefined);
    ring?.tasks.push(reminder.task);
  }
  return { alarms: rings.map(alarmOf), make_up: again.map((ring) => ({ ...alarmOf(ring), make_up: true })) };
}

/** The text kept for `task`, else the name of a reminder; null when neither says what to do. */
function wordsFor({ schedules, texts }: AssistantRecordStores, task: string): string | null {
  const reminder = schedules.reminder(task);
  const named = reminder && `提醒主人这一件：${reminder.name}。直接发一句，不用另外去查。`;
  return texts.get(task)?.text ?? named;
}

/**
 * What a run that starts `now` is to do; null when nothing says it. A reminder told late says so, whatever kept it, or
 * 「三点开会」 would be told as if it were still to come. One that waited for its channel's next fixed time was not missed.
 */
export function workOf(
  stores: AssistantRecordStores,
  { task, due_at }: Pick<StartAnswer, 'task' | 'due_at'>,
  now: number,
): string | null {
  const work = wordsFor(stores, task);
  const reminder = stores.schedules.reminder(task);
  const due = Date.parse(due_at ?? '');
  if (work === null || reminder === null || !(now - due > EARLY_MS)) return work;
  const { month, day, hour, minute } = localTime(due, reminder.zone);
  const planned = `${month} 月 ${day} 日 ${two(hour)}:${two(minute)}（主人的时间）`;
  return now - reminder.rings_at > EARLY_MS
    ? `这一条迟了，原定 ${planned}：先说明是补发的，别说成现在才到点。\n${work}`
    : `这一条原定 ${planned}，这个频道的闹钟到现在才响：说出原定的时间，别说成现在才到点。\n${work}`;
}

/** Whether `change` would make another reminder of `known`, which is still to come: it has another name and another time. */
export const replaces = (
  known: RegisteredTask | undefined,
  { name, at }: { name?: string | undefined; at?: number | undefined },
): known is RegisteredTask & { once_at: string } =>
  known?.once_at !== undefined &&
  known.enabled &&
  at !== undefined &&
  at !== Date.parse(known.once_at) &&
  name !== undefined &&
  name !== known.name;

/**
 * What a reminder is told with, after a change. Under another name the text kept for it may be about something else, so
 * it is forgotten, and handed back to the assistant to keep again where it still fits.
 */
export function wordsOf(
  stores: AssistantRecordStores,
  known: RegisteredTask | undefined,
  change: { task: string; name?: string | undefined },
): Record<string, unknown> {
  if (stores.schedules.reminder(change.task) === null) return {};
  const text = stores.texts.get(change.task)?.text;
  const renamed = known !== undefined && change.name !== undefined && change.name !== known.name;
  if (text !== undefined && renamed) forget(stores, [change.task]);
  return {
    work: wordsFor(stores, change.task),
    ...(text !== undefined && renamed ? { text_dropped: text } : {}),
  };
}

/** Forgets what is kept about `tasks` beside the registry. */
export function forget({ texts, trials }: AssistantRecordStores, tasks: readonly string[]): void {
  texts.drop(tasks);
  trials.forget(tasks);
}

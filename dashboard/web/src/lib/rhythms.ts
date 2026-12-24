/**
 * How often a scheduled task comes, the category 定时任务 sorts it into, read from the task itself: nobody has to file
 * a task anywhere. What comes once is a category of its own.
 */
import type { ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';

export const RHYTHMS = ['daily', 'weekly', 'monthly', 'yearly', 'once'] as const;
export type Rhythm = (typeof RHYTHMS)[number];
export const RHYTHM_WORDS: Readonly<Record<Rhythm, string>> = {
  daily: '每天',
  weekly: '每周',
  monthly: '每月',
  yearly: '每年',
  once: '一次性提醒',
};

export const isRhythm = (text: string | undefined): text is Rhythm => RHYTHMS.some((each) => each === text);

const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
/** From this many days a week on, a task is one of every day (周一到周五). */
const MOST_DAYS = 5;

function weekday(text: string): number {
  const named = DAY_NAMES.indexOf(text.toUpperCase());
  return named >= 0 ? named : /^[0-7]$/.test(text) ? Number(text) % 7 : NaN;
}

/** The weekdays (0 is Sunday) of a cron's fifth field, in order; null when it is not a plain list or range of them. */
export function weekdaysOf(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const [from = '', to = from, ...more] = part.split('-');
    const [first, last] = [weekday(from), weekday(to)];
    if (more.length > 0 || Number.isNaN(first) || Number.isNaN(last)) return null;
    // A range may go over the end of the week (6-0), and 0-7 is all of it.
    const count = from === to ? 1 : ((last - first + 7) % 7 || 7) + (last === first ? 0 : 1);
    for (let step = 0; step < count; step += 1) days.add((first + step) % 7);
  }
  return [...days].sort((a, b) => a - b);
}

/** A cron's five fields; one that leaves nothing out is `*`, however it is written. */
export function fieldsOf(cron: string): [minute: string, hour: string, day: string, month: string, week: string] {
  const [minute = '*', hour = '*', day = '*', month = '*', week = '*'] = cron
    .split(' ')
    .map((field) => (field === '?' || field === '*/1' ? '*' : field));
  return [minute, hour, day, month, week];
}

export function rhythmOf(task: Pick<ScheduledTask, 'cron' | 'once_at'>): Rhythm {
  if (task.once_at !== undefined) return 'once';
  const [, , day, month, week] = fieldsOf(task.cron);
  if (month !== '*') return 'yearly';
  if (week !== '*') {
    // 1#2 and 5L are one certain week of the month.
    if (/[#L]/i.test(week)) return 'monthly';
    return (weekdaysOf(week)?.length ?? 1) >= MOST_DAYS ? 'daily' : 'weekly';
  }
  // Every second day is still an everyday thing; every two weeks (*/14) is not.
  return day === '*' || day === '*/2' ? 'daily' : 'monthly';
}

const order = (task: ScheduledTask): number => RHYTHMS.indexOf(rhythmOf(task));

/** Tasks by how often they come, then by channel, then by what comes next. */
export function byRhythm(tasks: readonly ScheduledTask[]): ScheduledTask[] {
  const next = (task: ScheduledTask) => task.next_at ?? task.once_at ?? '';
  return tasks.toSorted(
    (a, b) =>
      order(a) - order(b) ||
      (a.channel ?? '').localeCompare(b.channel ?? '') ||
      next(a).localeCompare(next(b)) ||
      a.name.localeCompare(b.name),
  );
}

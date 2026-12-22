/**
 * The assistant's scheduled tasks (GetSchedulesView) as 定时任务 shows them: how each run ended in the page's words, the
 * days, and how long each task may go without being done. Plain values, no charts; "now" is when the registry was
 * read, which is when it judged every run.
 */
import type {
  ReadSchedulesResponse,
  ScheduledRun,
  ScheduledTask,
} from '@ziyixi/proto/assistant/records/v1/records_service_wire';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const DAYS_SHOWN = 14;

/** How a run counts on the page. */
export type Kind = 'ok' | 'back' | 'missed' | 'owed' | 'running' | 'later';
export const KIND_WORDS: Readonly<Record<Kind, string>> = {
  ok: '按时做完',
  back: '补回来',
  missed: '漏了',
  owed: '等着补',
  running: '在跑',
  later: '还没到点',
};

export function kindOf(run: Pick<ScheduledRun, 'state' | 'made_up'>): Kind {
  switch (run.state) {
    case 'done':
      return run.made_up ? 'back' : 'ok';
    case 'missed':
    case 'unfinished':
    case 'failed':
      return 'missed';
    case 'owed':
      return 'owed';
    case 'running':
      return 'running';
    default:
      return 'later';
  }
}

/** What went wrong first with a run that was not simply done on time. */
export type Reason = 'not_started' | 'not_finished' | 'said_failed';
export const REASON_WORDS: Readonly<Record<Reason, string>> = {
  not_started: '到点没开始',
  not_finished: '开始了没做完',
  said_failed: '说了没做成',
};

/** Null for a run that went as planned, or is not over yet. */
export function reasonOf(run: ScheduledRun): Reason | null {
  if (run.state === 'failed') return 'said_failed';
  if (run.state === 'unfinished') return 'not_finished';
  if (run.state === 'missed') return 'not_started';
  // Late or made up: a second start means that the first one did not get there.
  if (run.state === 'owed') return run.starts > 0 ? 'not_finished' : 'not_started';
  return run.made_up ? (run.starts > 1 ? 'not_finished' : 'not_started') : null;
}

/** One time a task is due: a run of the registry, or a time still to come (`run` null). */
export interface Slot {
  readonly task: ScheduledTask;
  readonly due: number;
  readonly kind: Kind;
  readonly run: ScheduledRun | null;
}

/** The first moment of the browser's day `back` days before the one of `ms`. */
export function dayStart(ms: number, back = 0): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - back).valueOf();
}

/** Every known time of `tasks` from `from` on (up to `to`), oldest first: the runs, then what is still to come. */
export function slotsBetween(tasks: readonly ScheduledTask[], from: number, to: number): Slot[] {
  return tasks
    .flatMap((task): Slot[] => {
      const runs = task.runs.map((run): Slot => ({ task, due: Date.parse(run.due_at), kind: kindOf(run), run }));
      const known = new Set(runs.map((slot) => slot.due));
      const coming = task.upcoming
        .map((at): Slot => ({ task, due: Date.parse(at), kind: 'later', run: null }))
        .filter((slot) => !known.has(slot.due));
      return [...runs, ...coming];
    })
    .filter((slot) => slot.due >= from && slot.due < to)
    .sort((a, b) => a.due - b.due);
}

export const countKind = (slots: readonly Slot[], kind: Kind): number =>
  slots.filter((slot) => slot.kind === kind).length;

/** The starts of the last `DAYS_SHOWN` days, today's last. */
export function lastDays(now: number): number[] {
  return Array.from({ length: DAYS_SHOWN }, (_, index) => dayStart(now, DAYS_SHOWN - 1 - index));
}

/** The first moment of the day after the one that starts at `day` (a day may have 23 or 25 hours). */
export const nextDay = (day: number): number => dayStart(day, -1);

export interface DayCell {
  readonly state: 'ok' | 'warn' | 'danger' | 'idle' | 'unknown';
  readonly text: string;
}

/** One task on one day, by the worst of its runs; a day before the task first reported is unknown, never fine. */
export function dayCell(task: ScheduledTask, day: number): DayCell {
  const end = nextDay(day);
  if (task.watched_since === null || Date.parse(task.watched_since) >= end)
    return { state: 'unknown', text: '还没有记录' };
  const slots = slotsBetween([task], day, end);
  const later = countKind(slots, 'later');
  const missed = countKind(slots, 'missed');
  const back = countKind(slots, 'back');
  if (slots.length === 0) return { state: 'idle', text: '这天不用跑' };
  if (missed > 0) return { state: 'danger', text: `该跑 ${slots.length} 次，漏了 ${missed} 次` };
  if (countKind(slots, 'owed') > 0) return { state: 'warn', text: '到点没做成，等着补' };
  if (back > 0) return { state: 'warn', text: `没按时跑，补回来 ${back} 次` };
  if (later === slots.length) return { state: 'idle', text: '还没到点' };
  const rest = later > 0 ? `，还有 ${later} 次没到点` : '';
  return { state: 'ok', text: `${slots.length - later} 次都按时${rest}` };
}

const HOUR_MS = 60 * MINUTE_MS;
const tenth = (value: number): string => String(value < 10 ? Math.round(value * 10) / 10 : Math.round(value));

/** 45 分钟, 4.5 小时, 2.8 天. */
export function span(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(0, Math.round(ms / MINUTE_MS))} 分钟`;
  if (ms < 48 * HOUR_MS) return `${tenth(ms / HOUR_MS)} 小时`;
  return `${tenth(ms / DAY_MS)} 天`;
}

export interface SinceDone {
  /** Since it was last done; null when it never was. */
  readonly since: number | null;
  /** The longest it may go: until the time after that one is too late to make up. */
  readonly most: number | null;
}

/** How long ago a task was last done, and how long it may take until the next time must be done. */
export function sinceDone(task: ScheduledTask, now: number): SinceDone {
  if (task.last_done_at === null) return { since: null, most: null };
  const done = Date.parse(task.last_done_at);
  const last = task.runs.findLast((run) => run.state === 'done');
  const covered = last === undefined ? done : Date.parse(last.due_at);
  const dues = [...task.runs.map((run) => run.due_at), ...(task.next_at === null ? [] : [task.next_at])];
  const next = dues.map((at) => Date.parse(at)).find((due) => due > covered);
  return {
    since: Math.max(0, now - done),
    most: next === undefined ? null : next + task.valid_minutes * MINUTE_MS - done,
  };
}

/** Minutes a run waited for its start and minutes it ran; null for a part that is not known. */
export function minutesOf(run: ScheduledRun, now: number): { waited: number | null; ran: number | null } {
  if (run.started_at === null) return { waited: null, ran: null };
  const started = Date.parse(run.started_at);
  const ended = run.finished_at === null ? (run.state === 'running' ? now : null) : Date.parse(run.finished_at);
  return {
    waited: Math.max(0, Math.round((started - Date.parse(run.due_at)) / MINUTE_MS)),
    ran: ended === null ? null : Math.max(1, Math.round((ended - started) / MINUTE_MS)),
  };
}

const two = (value: number): string => String(value).padStart(2, '0');
const clockOf = (ms: number): string => `${two(new Date(ms).getHours())}:${two(new Date(ms).getMinutes())}`;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 今天 21:30, 明天 07:30, 周日 19:47, 2/1 09:30. */
export function whenNext(at: string | null, now: number): string {
  if (at === null) return '停了';
  const ms = Date.parse(at);
  const days = Math.round((dayStart(ms) - dayStart(now)) / DAY_MS);
  const date = new Date(ms);
  const day =
    days <= 0
      ? '今天'
      : days === 1
        ? '明天'
        : days < 7
          ? (WEEKDAYS[date.getDay()] ?? '')
          : `${date.getMonth() + 1}/${date.getDate()}`;
  return `${day} ${clockOf(ms)}`;
}

/** The task's schedule in words, in the browser's clock: 每天 10:30、21:30, 每天 5 次, 每周三 19:52, 每月 1 日 09:30. */
export function everyText(task: ScheduledTask): string {
  if (task.next_at === null) return '停了';
  const next = Date.parse(task.next_at);
  const [, , day = '*', month = '*', weekday = '*'] = task.cron.split(' ');
  if (month !== '*') return task.cron;
  if (day === '*' && weekday === '*') {
    if (task.upcoming.length > 2) return `每天 ${task.upcoming.length} 次`;
    const clocks = task.upcoming.map((at) => clockOf(Date.parse(at))).sort();
    return `每天 ${clocks.length === 0 ? clockOf(next) : clocks.join('、')}`;
  }
  if (day === '*' && /^\d$/.test(weekday)) return `每${WEEKDAYS[new Date(next).getDay()]} ${clockOf(next)}`;
  if (weekday === '*' && /^\d+$/.test(day)) return `每月 ${new Date(next).getDate()} 日 ${clockOf(next)}`;
  return task.cron;
}

export const MAKE_UP_WORDS: Readonly<Record<string, string>> = {
  rerun: '补一次',
  rerun_unstarted: '没开始的才补一次',
  none: '不补，下一次接上',
};

/** The runs of a day the page counts, and the task starts of each day (each start reads the agreements). */
export function startsBetween(registry: ReadSchedulesResponse, from: number, to: number): number {
  return registry.tasks
    .flatMap((task) => task.runs)
    .filter((run) => run.started_at !== null)
    .filter((run) => Date.parse(run.started_at ?? '') >= from && Date.parse(run.started_at ?? '') < to)
    .reduce((sum, run) => sum + run.starts, 0);
}

/** The day the registry first watched a task; null before any task reported. */
export function firstWatched(registry: ReadSchedulesResponse): number | null {
  const known = registry.tasks.flatMap((task) => (task.watched_since === null ? [] : [Date.parse(task.watched_since)]));
  return known.length === 0 ? null : Math.min(...known);
}

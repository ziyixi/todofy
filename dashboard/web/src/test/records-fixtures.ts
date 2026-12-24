/** Synthetic answers of the assistant's view: made-up tasks, no real name, time or wording. */
import type { SchedulesView } from '@ziyixi/proto/dashboard/ui/v1/assistant_view_wire';
import type { ScheduledRun, ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

/** A scenario's answers to the assistant's two views. */
export interface RecordAnswers {
  /** The assistant's schedules (GetSchedulesView); absent: schedulesView(NOW); null: the read fails. */
  schedules?: SchedulesView | null;
}

export interface Plan {
  readonly task: string;
  readonly name: string;
  /** Its times of the day, UTC. */
  readonly at: readonly (readonly [hour: number, minute: number])[];
  readonly weekday?: number;
  readonly monthday?: number;
  /** 1 to 12: once a year. */
  readonly month?: number;
  readonly minutes: number;
  readonly valid: number;
  readonly makeUp?: ScheduledTask['make_up'];
  /** Days ago (0 today) and which time of that day → what happened instead of a run on time. */
  readonly odd?: Readonly<Record<string, 'late' | 'missed' | 'unfinished' | 'failed'>>;
  /** Watched since this many days ago; null: never reported. */
  readonly since?: number | null;
}

export const PLANS: readonly Plan[] = [
  { task: 'morning', name: '早间汇总', at: [[15, 30]], minutes: 6, valid: 270, odd: { '8/0': 'late' } },
  { task: 'check', name: '上午检查', at: [[16, 21]], minutes: 8, valid: 579, odd: { '5/0': 'late', '0/0': 'late' } },
  {
    task: 'round',
    name: '巡查',
    at: [
      [5, 30],
      [18, 30],
    ],
    minutes: 14,
    valid: 40,
    makeUp: 'rerun_unstarted',
    odd: { '7/1': 'unfinished' },
  },
  { task: 'report', name: '巡查汇总', at: [[19, 0]], minutes: 9, valid: 630, odd: { '7/0': 'late' } },
  {
    task: 'pulse',
    name: '轻查',
    at: [
      [0, 23],
      [3, 23],
      [15, 23],
      [18, 23],
      [21, 23],
    ],
    minutes: 2,
    valid: 60,
    makeUp: 'none',
    odd: { '9/0': 'missed', '5/3': 'missed', '0/3': 'missed' },
  },
  { task: 'midweek', name: '周三提醒', at: [[3, 52]], weekday: 4, minutes: 3, valid: 188, since: 9 },
  { task: 'weekly', name: '每周小结', at: [[3, 47]], weekday: 1, minutes: 11, valid: 2880 },
  {
    task: 'monthly',
    name: '每月检查',
    at: [[17, 30]],
    monthday: 1,
    minutes: 12,
    valid: 2880,
    odd: { '20/0': 'failed' },
  },
];

function cronOf(plan: Plan): string {
  const minute = plan.at[0]?.[1] ?? 0;
  const hours = plan.at.map(([hour]) => hour).join(',');
  return `${minute} ${hours} ${plan.monthday ?? '*'} ${plan.month ?? '*'} ${plan.weekday ?? '*'}`;
}

/** Every time `plan` is due from `from` up to `to`, with how it is named in `odd`. */
function duesOf(plan: Plan, from: number, to: number, now: number): { due: number; key: string }[] {
  const dues: { due: number; key: string }[] = [];
  const today = Math.floor(now / DAY);
  for (let day = Math.floor(from / DAY); day <= Math.floor(to / DAY); day += 1) {
    const date = new Date(day * DAY);
    if (plan.weekday !== undefined && date.getUTCDay() !== plan.weekday) continue;
    if (plan.monthday !== undefined && date.getUTCDate() !== plan.monthday) continue;
    if (plan.month !== undefined && date.getUTCMonth() + 1 !== plan.month) continue;
    plan.at.forEach(([hour, minute], index) => {
      const due = day * DAY + (hour * 60 + minute) * MINUTE;
      if (due >= from && due < to) dues.push({ due, key: `${today - day}/${index}` });
    });
  }
  return dues;
}

function runOf(plan: Plan, due: number, key: string, now: number): ScheduledRun {
  const odd = plan.odd?.[key];
  const started = odd === 'late' ? due + 140 * MINUTE : due + MINUTE;
  const finished = started + (plan.minutes + ((due / MINUTE) % 3)) * MINUTE;
  const run = { due_at: iso(due), starts: 1, started_at: iso(started), code: null };
  const never = { ...run, made_up: false, starts: 0, started_at: null, finished_at: null };
  if (odd === 'missed') return { ...never, state: 'missed' };
  // Late and not made up yet at `now`, or just due.
  if (started > now) return { ...never, state: odd === 'late' ? 'owed' : 'waiting' };
  if (odd === 'unfinished') return { ...run, state: 'unfinished', made_up: false, finished_at: null };
  if (odd === 'failed')
    return { ...run, state: 'failed', made_up: false, finished_at: iso(finished), code: 'source_unavailable' };
  if (finished > now) return { ...run, state: 'running', made_up: odd === 'late', finished_at: null };
  return { ...run, state: 'done', made_up: odd === 'late', finished_at: iso(finished) };
}

function taskOf(plan: Plan, now: number, days: number): ScheduledTask {
  const since = plan.since === undefined ? days : plan.since;
  const from = since === null ? now : now - since * DAY;
  const runs = duesOf(plan, from, now, now).map(({ due, key }) => runOf(plan, due, key, now));
  const coming = duesOf(plan, now, now + 366 * DAY, now).map(({ due }) => iso(due));
  const done = runs.findLast((run) => run.state === 'done');
  const cron = cronOf(plan);
  return {
    task: plan.task,
    name: plan.name,
    cron,
    time_zone: 'UTC',
    enabled: true,
    make_up: plan.makeUp ?? 'rerun',
    grace_minutes: 30,
    valid_minutes: plan.valid,
    watched_since: since === null ? null : iso(from),
    next_at: coming[0] ?? null,
    runs,
    last_done_at: done?.finished_at ?? null,
    upcoming: coming.filter((at) => Date.parse(at) <= now + DAY),
  };
}

export interface Reminder {
  readonly task: string;
  readonly name: string;
  /** Minutes from `now`; one in the past is over. */
  readonly inMinutes: number;
  readonly missed?: boolean;
}

export const REMINDERS: readonly Reminder[] = [
  { task: 'call-back', name: '给修车行回电话', inMinutes: 2 * 24 * 60 + 60 },
  { task: 'renew-card', name: '续借图书馆的书', inMinutes: 9 * 24 * 60 - 120 },
  { task: 'water-plants', name: '浇花', inMinutes: -3 * 24 * 60 },
  { task: 'send-form', name: '寄出表格', inMinutes: -11 * 24 * 60 + 90, missed: true },
];

/** A reminder as the registry answers it: no longer enabled once it is over. */
export function reminderOf({ task, name, inMinutes, missed = false }: Reminder, now: number): ScheduledTask {
  const due = now + inMinutes * MINUTE;
  const at = new Date(due);
  const over = due <= now;
  const started = missed ? null : iso(due + MINUTE);
  const finished = missed ? null : iso(due + 2 * MINUTE);
  const run: ScheduledRun = {
    due_at: iso(due),
    state: missed ? 'missed' : 'done',
    made_up: false,
    starts: missed ? 0 : 1,
    started_at: started,
    finished_at: finished,
    code: null,
  };
  return {
    task,
    name,
    cron: `${at.getUTCMinutes()} ${at.getUTCHours()} ${at.getUTCDate()} ${at.getUTCMonth() + 1} *`,
    time_zone: 'UTC',
    enabled: !over,
    make_up: 'rerun',
    grace_minutes: 30,
    valid_minutes: 24 * 60,
    watched_since: iso(due - 4 * DAY),
    next_at: over ? null : iso(due),
    runs: over ? [run] : [],
    last_done_at: over ? finished : null,
    upcoming: !over && due <= now + DAY ? [iso(due)] : [],
    once_at: iso(due),
  };
}

export const YEARLY: Plan = {
  task: 'yearly',
  name: '每年核对',
  at: [[15, 30]],
  monthday: 1,
  month: 3,
  minutes: 9,
  valid: 10_080,
};

/** The registry with a task of every category: those of PLANS, a yearly one and the reminders. */
export function sortedSchedulesView(now: number): SchedulesView {
  const view = schedulesView(now, 28, [...PLANS, YEARLY]);
  const tasks = [...view.registry.tasks, ...REMINDERS.map((each) => reminderOf(each, now))];
  return { ...view, registry: { ...view.registry, tasks } };
}

/** The registry as read at `now`: eight tasks over the last `days` days, a few late or missed. */
export function schedulesView(now: number, days = 28, plans: readonly Plan[] = PLANS): SchedulesView {
  return {
    name: 'schedulesView',
    registry: {
      generated_at: iso(now),
      last_sync_at: iso(now - 2 * DAY),
      tasks: plans.map((plan) => taskOf(plan, now, days)),
    },
  };
}

/** The same registry before anything reported: every task known, no run. */
export function silentSchedulesView(now: number): SchedulesView {
  return schedulesView(
    now,
    28,
    PLANS.map((plan) => ({ ...plan, since: null })),
  );
}

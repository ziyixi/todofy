/** Synthetic answers of the assistant's two views: made-up tasks and agreements, no real name, time or wording. */
import type { AgreementsView, SchedulesView } from '@ziyixi/proto/dashboard/ui/v1/assistant_view_wire';
import type {
  Agreement,
  AgreementVersion,
  ScheduledRun,
  ScheduledTask,
} from '@ziyixi/proto/assistant/records/v1/records_service_wire';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

/** A scenario's answers to the assistant's two views. */
export interface RecordAnswers {
  /** The assistant's schedules (GetSchedulesView); absent: schedulesView(NOW); null: the read fails. */
  schedules?: SchedulesView | null;
  /** The owner's agreements (GetAgreementsView); absent: agreementsView(NOW); null: the read fails. */
  agreements?: AgreementsView | null;
}

export interface Plan {
  readonly task: string;
  readonly name: string;
  /** Its times of the day, UTC. */
  readonly at: readonly (readonly [hour: number, minute: number])[];
  readonly weekday?: number;
  readonly monthday?: number;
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
  return `${minute} ${plan.at.map(([hour]) => hour).join(',')} ${plan.monthday ?? '*'} * ${plan.weekday ?? '*'}`;
}

/** Every time `plan` is due from `from` up to `to`, with how it is named in `odd`. */
function duesOf(plan: Plan, from: number, to: number, now: number): { due: number; key: string }[] {
  const dues: { due: number; key: string }[] = [];
  const today = Math.floor(now / DAY);
  for (let day = Math.floor(from / DAY); day <= Math.floor(to / DAY); day += 1) {
    const date = new Date(day * DAY);
    if (plan.weekday !== undefined && date.getUTCDay() !== plan.weekday) continue;
    if (plan.monthday !== undefined && date.getUTCDate() !== plan.monthday) continue;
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
  const coming = duesOf(plan, now, now + 40 * DAY, now).map(({ due }) => iso(due));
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

type Wording = readonly [text: string, daysAgo: number, quote?: string];
type Entry = readonly [
  key: string,
  title: string,
  subject: string,
  kind: Agreement['kind'],
  wordings: readonly Wording[],
  more?: { readonly daysLeft?: number; readonly audiences?: Agreement['audiences'] },
];

const ENTRIES: readonly Entry[] = [
  [
    'length',
    '汇总多长',
    '汇总',
    'preference',
    [
      ['分节写全', 47],
      ['一屏以内', 39],
      ['一屏以内，每条带一个数', 14, '还是一屏以内，不过每条最好带一个数字。'],
    ],
    { audiences: ['assistant', 'newsletter'] },
  ],
  [
    'weekend',
    '周末提醒',
    '提醒',
    'preference',
    [
      ['照常', 46],
      ['周末只在晚上提醒', 7],
    ],
  ],
  [
    'missed',
    '漏跑了怎么办',
    '巡查',
    'decision',
    [
      ['多跑几次', 42],
      ['登记以后只补一次', 23],
    ],
  ],
  [
    'report-count',
    '巡查汇总几次',
    '巡查',
    'decision',
    [
      ['每天 5 次', 44],
      ['每天 1 次，11 点', 28],
    ],
  ],
  [
    'time',
    '汇总几点发',
    '汇总',
    'preference',
    [
      ['早上 7 点', 47],
      ['早上 7 点半', 32],
    ],
  ],
  ['old-news', '旧消息', '汇总', 'preference', [['只放当天的', 29]]],
  ['rebuild', '页面重做', '在办的事', 'in_progress', [['按新样式逐页换', 29]], { daysLeft: 11 }],
  ['new-task', '新任务放哪', '任务清单', 'preference', [['先进收件箱，不猜日期', 44]]],
  ['who', '交给谁办', '助理怎么说话', 'decision', [['日常事务交给一个助理', 50]]],
  ['tone', '说话的样子', '助理怎么说话', 'preference', [['先说结论，不说客套话', 41]]],
  ['quiet', '年初少打扰', '提醒', 'preference', [['只提醒当天的事', 20]], { daysLeft: 5 }],
  ['mail', '哪些邮件要说', '邮件', 'preference', [['只说要我回的', 36]]],
];

const dayText = (ms: number) => iso(ms).slice(0, 10);

function agreementOf([key, title, subject, kind, wordings, more = {}]: Entry, now: number): Agreement {
  const { daysLeft, audiences = ['assistant'] } = more;
  const versions = wordings.map(([text, ago, quote = ''], index): AgreementVersion => {
    const next = wordings[index + 1];
    return {
      text,
      quote,
      decided_on: dayText(now - ago * DAY),
      recorded_at: iso(now - ago * DAY + MINUTE),
      ended_at: next === undefined ? null : iso(now - next[1] * DAY + MINUTE),
      source: 'owner',
    };
  });
  return {
    key,
    title,
    subject,
    kind,
    state: 'in_force',
    expires_on: daysLeft === undefined ? null : dayText(now + (daysLeft - 1) * DAY),
    audiences,
    versions,
  };
}

/** The agreements as read at `now`: a dozen, some with earlier wordings, two that run out, one weekly comparison. */
export function agreementsView(now: number): AgreementsView {
  return {
    name: 'agreementsView',
    records: {
      generated_at: iso(now),
      agreements: ENTRIES.map((entry) => agreementOf(entry, now)),
      reviews: [{ reviewed_at: iso(now - 3 * DAY), compared: 12, added: 1, changed: 0 }],
    },
  };
}

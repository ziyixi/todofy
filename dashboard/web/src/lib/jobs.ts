/**
 * The applications' scheduled jobs (GetJobOverview) as 后台任务 shows them: how each run ended, when a job runs, and how
 * it stands. The application judged its runs and whether it is late when Home read it; nothing is worked out again here.
 */
import type { Operation } from '@ziyixi/proto/common/operations/v1/operations_wire';
import type { DeclaredJob } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import type { Tone } from './labels';

const MINUTE_MS = 60_000;

export type RunKind = 'ok' | 'retried' | 'due' | 'running' | 'waiting' | 'failed';
export const RUN_WORDS: Readonly<Record<RunKind, string>> = {
  ok: '做完',
  retried: '重试后做完',
  due: '到点了，马上开始',
  running: '在做',
  waiting: '还没做成，会再试',
  failed: '没做成',
};

export interface Run {
  /** Its scheduled time. */
  readonly due: number;
  readonly kind: RunKind;
  readonly tries: number;
  readonly ended: number | null;
  /** From its first try to its end, the waits between tries included; null while it is not over. */
  readonly took: number | null;
  /** Why it, or its last try, failed. */
  readonly reason: string | null;
}

function kindOf({ state, attempt_count: tries = 0, error }: Operation): RunKind {
  if (state === 'succeeded') return tries > 1 ? 'retried' : 'ok';
  if (state === 'failed' || state === 'cancelled') return 'failed';
  // Not over, yet its application does not try it again by itself (Mail Hero's snapshot after its second try).
  if (error !== undefined) return error.retryable === true ? 'waiting' : 'failed';
  return tries === 0 ? 'due' : 'running';
}

/** A scheduled time that passed before the job was there: no run of it. */
const BEFORE_IT = 'job_first_seen';

const timeOf = (value: string | undefined): number | null => (value === undefined ? null : Date.parse(value));

/** The runs its application keeps, oldest first. */
export function runsOf({ job }: DeclaredJob): Run[] {
  return (job?.recent_runs ?? [])
    .filter((run) => run.error?.reason !== BEFORE_IT)
    .map((run): Run => {
      const [started, ended] = [timeOf(run.start_time), timeOf(run.end_time)];
      return {
        due: Date.parse(run.create_time ?? ''),
        kind: kindOf(run),
        tries: run.attempt_count ?? 0,
        ended,
        took: started === null || ended === null ? null : Math.max(0, ended - started),
        reason: run.error?.reason ?? null,
      };
    })
    .sort((a, b) => a.due - b.due);
}

/** A record holds this many runs (common.jobs.v1 Job.recent_runs): a week of a daily job, eight hours of an hourly one. */
export const RUNS_KEPT = 8;

/** From when a job's record is whole, if runs before it may be gone; null when nothing ran before the first one kept. */
export function keptSince({ job }: DeclaredJob): number | null {
  const kept = job?.recent_runs ?? [];
  if (kept.length < RUNS_KEPT || kept.some((run) => run.error?.reason === BEFORE_IT)) return null;
  return Math.min(...kept.map((run) => Date.parse(run.create_time ?? '')));
}

export interface Standing {
  readonly label: string;
  readonly tone: Tone;
}

/** How a job stands: whether the run that should be done by now is, then how the newest one goes. */
export function standingOf(declared: DeclaredJob): Standing {
  if (declared.job === undefined) return { label: '看不到记录', tone: 'neutral' };
  if (declared.job.late === true) return { label: '晚了', tone: 'danger' };
  const last = runsOf(declared).at(-1);
  if (last === undefined) return { label: '还没跑过', tone: 'neutral' };
  if (last.kind === 'waiting') return { label: '等着再试', tone: 'warn' };
  if (last.kind === 'failed') return { label: '上次没做成', tone: 'warn' };
  return last.kind === 'running' || last.kind === 'due'
    ? { label: '在做', tone: 'info' }
    : { label: '正常', tone: 'ok' };
}

/**
 * From when the records are: the newest status one of them came with. Home reads its own (`home`) with every answer, so
 * they say nothing of the others; null while no other is there.
 */
export function recordsReadAt(jobs: readonly DeclaredJob[], home: string | undefined): string | null {
  const times = jobs.flatMap(({ entry, read_time: at }) => (entry === home || at === undefined ? [] : [at]));
  return times.toSorted((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
}

const REASONS: Readonly<Record<string, string>> = {
  job_timeout: '超过一次能用的时间',
  job_too_late: '过了时限还没做成',
  job_superseded: '没赶上，下一次接着做',
  internal: '程序出错',
  error: '程序出错',
  oom_killed: '内存不够',
  deadline_exceeded: '超过一次能用的时间',
  evicted: '被服务器挤掉了',
  sync_check_failed: '检查没有通过',
};
/** What the end of a job's own code says; its start names whom the job called. */
const ENDINGS: readonly (readonly [ending: string, words: string])[] = [
  ['_unavailable', '对方没有回应'],
  ['_unreachable', '对方没有回应'],
  ['_unusable', '对方拒绝了调用'],
  ['_refused', '对方不收'],
  ['_unreadable', '读不出来'],
];
/** A failure in words; a code of the job's own stays beside them, or as it is when nothing is known of it. */
export function reasonText(code: string): string {
  const words = ENDINGS.find(([ending]) => code.endsWith(ending))?.[1];
  return REASONS[code] ?? (words === undefined ? code : `${words}（${code}）`);
}

const two = (value: number): string => String(value).padStart(2, '0');

const clock = (hours: number, minute: string): string => `${two(hours)}:${two(Number(minute))}`;
/** Hours to add to one in `zone` for the browser's clock at that moment; whole hours in every zone the jobs name. */
function hoursAhead(zone: string, at: Date): number {
  const there = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(at);
  return at.getHours() - Number(there) + 24;
}

/** When it runs, a daily time in the browser's clock: 每天 21:25, 每天 05:40、17:40, 每 2 小时第 15 分. */
export function everyText({ schedule, time_zone: zone, job }: DeclaredJob): string {
  const [minute = '', hour = '', day = '', ...rest] = schedule.split(' ');
  const plain = /^\d+$/.test(minute) && rest.every((field) => field === '*');
  const every = /^\*(?:\/(\d+))?$/.exec(hour);
  if (plain && day === '*' && every !== null)
    return `每${every[1] === undefined ? '' : ` ${every[1]} `}小时第 ${minute} 分`;
  if (!plain || !/^\d+(?:,\d+)*$/.test(hour)) return `${schedule}（${zone}）`;
  const hours = hour.split(',').map(Number);
  const next = timeOf(job?.next_run_time);
  if (day === '*' && next !== null) {
    const ahead = hoursAhead(zone, new Date(next));
    const here = hours.map((each) => (each + ahead) % 24).sort((a, b) => a - b);
    return `每天 ${here.map((each) => clock(each, minute)).join('、')}`;
  }
  const times = hours.map((each) => clock(each, minute)).join('、');
  if (day === '*') return `每天 ${times}（${zone}）`;
  return /^\d+(?:,\d+)*$/.test(day)
    ? `每月 ${day.replaceAll(',', '、')} 日 ${times}（${zone}）`
    : `${schedule}（${zone}）`;
}

export const nextOf = ({ job }: DeclaredJob): number | null => timeOf(job?.next_run_time);

/** 不到 1 分钟, 12 分钟, 1.5 小时. */
export function tookText(ms: number): string {
  if (ms < MINUTE_MS) return ms < 1000 ? '不到 1 秒' : `${String(Math.round(ms / 1000))} 秒`;
  const minutes = ms / MINUTE_MS;
  return minutes < 60 ? `${String(Math.round(minutes))} 分钟` : `${(minutes / 60).toFixed(1)} 小时`;
}

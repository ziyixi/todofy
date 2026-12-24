/** Synthetic answers of 后台任务: made-up jobs of the fixtures' applications, one of each way a run can end. */
import type { Operation } from '@ziyixi/proto/common/operations/v1/operations_wire';
import type { Job } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import type { DeclaredJob, JobOverview } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RUNS = 8;
/** As the wire writes a time: whole seconds. */
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** A scenario's answer to 后台任务. */
export interface JobAnswers {
  /** The declared jobs (GetJobOverview); absent: jobOverview(NOW); null: the read fails. */
  jobs?: JobOverview | null;
}

/** A daily run at `due`: done at its first try after `took`, unless `patch` says otherwise. */
export function jobRun(job: string, due: number, took: number, patch: Partial<Operation> = {}): Operation {
  return {
    name: `operations/${job}-${String(due)}`,
    kind: job,
    state: 'succeeded',
    attempt_count: 1,
    create_time: iso(due),
    start_time: iso(due + MINUTE),
    end_time: iso(due + MINUTE + took),
    ...patch,
  };
}

interface Plan {
  readonly id: string;
  readonly entry: string;
  readonly title: string;
  /** Its time of the day, UTC. */
  readonly at: readonly [hour: number, minute: number];
  readonly timeout?: number;
  readonly took?: number;
  /** Days ago → what happened instead of a run done at its first try. */
  readonly odd?: Readonly<Record<number, Partial<Operation>>>;
  /** No record of it can be read. */
  readonly silent?: true;
  readonly late?: true;
}

const FAILED: Partial<Operation> = {
  state: 'failed',
  attempt_count: 5,
  error: { reason: 'job_too_late', retryable: false },
};

const PLANS: readonly Plan[] = [
  { id: 'home-backup', entry: 'home', title: '个人控制台备份', at: [5, 47], took: 4000 },
  {
    id: 'mail-backup',
    entry: 'mail-hero',
    title: '邮件 › 收件的快照备份',
    at: [4, 17],
    took: 7 * MINUTE,
    timeout: 10,
    odd: { 3: { attempt_count: 2 } },
  },
  { id: 'todofy-backup', entry: 'todofy', title: '邮件 › 摘要的备份', at: [10, 0], took: 40_000, odd: { 5: FAILED } },
  { id: 'watch-backup', entry: 'watch', title: '网页监视备份', at: [11, 23], odd: { 0: FAILED }, late: true },
  { id: 'store-backup', entry: 'nowhere', title: '整库备份', at: [11, 35], silent: true },
];

function jobOf({ id, at, took = 9000, odd = {}, late }: Plan, now: number): Job {
  const midnight = Math.floor(now / DAY) * DAY;
  const today = midnight + (at[0] * 60 + at[1]) * MINUTE;
  const newest = today <= now ? today : today - DAY;
  const runs = Array.from({ length: RUNS }, (_, back) => jobRun(id, newest - back * DAY, took, odd[back]));
  return {
    name: `jobs/${id}`,
    next_run_time: iso(newest + DAY),
    expected_run_time: iso(newest),
    ...(late === undefined ? {} : { late }),
    recent_runs: runs,
  };
}

export function jobOverview(now: number): JobOverview {
  return {
    name: 'jobOverview',
    jobs: PLANS.map((plan): DeclaredJob => {
      const [hour, minute] = plan.at;
      return {
        id: plan.id,
        entry: plan.entry,
        title: plan.title,
        schedule: `${String(minute)} ${String(hour)} * * *`,
        time_zone: 'Etc/UTC',
        timeout_minutes: plan.timeout ?? 30,
        give_up_hours: 20,
        ...(plan.silent === true ? {} : { read_time: iso(now), job: jobOf(plan, now) }),
      };
    }),
  };
}

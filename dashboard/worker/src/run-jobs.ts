/**
 * The jobs of a failed run on `main` (docs/design.md §4.1): which failed and at which step, and whether the run failed
 * only because GitHub found no machine for one of its jobs. github-actions.ts asks for them once per failed run it
 * keeps; the item of the workflow then names the jobs, and a run without a machine is an item of its own.
 *
 * GitHub cancels a job it finds no runner for within about 15 minutes: no runner, no step, and the run fails although
 * nothing of that job ran. Deploy starts such a run again (.github/scripts/redispatch.py `unassigned`, the same rule;
 * both sides read test/fixtures/run-jobs-cases.json).
 *
 * A job at its `timeout-minutes` ends cancelled, and so does the whole run, even when a gate then fails (tried on GitHub,
 * 2026-12-25). `outOfTime` tells such a run from one that a person or a newer run stopped, by the same shared cases.
 *
 * Of the answer only the names of at most RUN_JOBS_NAMED_MAX failed jobs and their failed step are kept, as ids of
 * letters, digits, dots, dashes and underscores (the workflow files are public); never a log, a URL or an account.
 */

/** Jobs asked for: GitHub's largest page. CI's runs reach about 75; the jobs past the page would not be judged or named. */
export const RUN_JOBS_PER_PAGE = 100;
/** GitHub cancels a job at its limit and then gives its last steps five minutes, so it ends less than this after it. */
export const LIMIT_SLACK_MINUTES = 6;
/** Failed jobs named; an item holds at most 12 ids. */
export const RUN_JOBS_NAMED_MAX = 3;

/** A failed job and the first step of it that failed; null: it never came to one. */
export interface FailedJob {
  readonly job: string;
  readonly step: string | null;
}

export interface RunJobs {
  /** The run failed only because GitHub found no machine for a job of it. */
  readonly no_runner: boolean;
  /** Its failed jobs, and the first of them. */
  readonly count: number;
  readonly named: readonly FailedJob[];
}

/** The read's URL: the jobs of the run's latest attempt. */
export function jobsUrl(repository: string, run: number): string {
  return `https://api.github.com/repos/${repository}/actions/runs/${String(run)}/jobs?filter=latest&per_page=${String(RUN_JOBS_PER_PAGE)}`;
}

type Row = Readonly<Record<string, unknown>>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);

const BROKEN: readonly unknown[] = ['failure', 'timed_out', 'startup_failure'];
const broken = (row: Row): boolean => BROKEN.includes(row.conclusion);
const cancelled = (row: Row): boolean => row.conclusion === 'cancelled';
const hadRunner = (job: Row): boolean => typeof job.runner_id === 'number' && job.runner_id > 0;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
/** The minutes a workflow gives each of its jobs, by the job's name on GitHub; `*` stands for what GitHub fills in. */
export type JobLimits = Readonly<Record<string, readonly number[]>>;

/** Whether the job name `name` is one of `pattern` (JobLimits). */
function named(pattern: string, name: string): boolean {
  const parts = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`).test(name);
}

/** Whether a job was cancelled on its machine just after its own limit. */
function atLimit(job: Row, limits: JobLimits): boolean {
  if (!cancelled(job) || !hadRunner(job)) return false;
  const minutes = (Date.parse(text(job.completed_at)) - Date.parse(text(job.started_at))) / 60_000;
  const over = (limit: number): boolean => minutes >= limit && minutes < limit + LIMIT_SLACK_MINUTES;
  return Object.entries(limits).some(([pattern, own]) => own.some(over) && named(pattern, text(job.name)));
}

/** A job's or step's name as an ops-v1 id (`RunId`); null when it holds no letter or digit of ASCII. */
function idOf(name: unknown): string | null {
  const id = (typeof name === 'string' ? name : '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return id === '' ? null : id;
}

/**
 * The failed jobs of an answer, in GitHub's order: those that reached their time limit (`limits`), then those that failed, or
 * without either the ones cancelled on their machine; null when the answer is not a listing of a run's jobs, or when a job
 * is not over because the run was started again. A cancellation on a runner always rules out no_runner. A failure
 * may be just a gate reporting that a job got no machine when it started only once every job that did
 * not fail had ended. (A later leg of a matrix also starts after an earlier one ended, but beside others.) Jobs the page
 * leaves out may have failed by themselves, so such a run never counts as without a machine.
 */
export function runJobs(answer: unknown, limits: JobLimits): RunJobs | null {
  if (!isRow(answer) || !Array.isArray(answer.jobs) || !answer.jobs.every(isRow)) return null;
  const jobs: readonly Row[] = answer.jobs;
  if (jobs.some((job) => job.status !== 'completed')) return null;
  const failed = jobs.filter(broken);
  const stopped = jobs.filter((job) => cancelled(job) && hadRunner(job));
  const own = [...failed, ...stopped];
  const others = jobs.filter((job) => job.conclusion !== 'skipped' && !own.includes(job));
  const late = stopped.filter((job) => atLimit(job, limits));
  const shown = late.length + failed.length > 0 ? [...late, ...failed] : stopped;
  const first = shown.slice(0, RUN_JOBS_NAMED_MAX).map(({ name, steps }) => {
    const rows = rowsOf(steps);
    return { job: idOf(name) ?? 'job', step: idOf((rows.find(broken) ?? rows.find(cancelled))?.name) };
  });
  return {
    no_runner:
      stopped.length === 0 &&
      answer.total_count === jobs.length &&
      others.some((job) => cancelled(job) && rowsOf(job.steps).length === 0) &&
      own.every((job) => others.every((other) => text(job.started_at) >= text(other.completed_at))),
    count: shown.length,
    named: first,
  };
}

/** Whether a cancelled run was stopped by a time limit; false while its jobs are not over or not all listed. */
export function outOfTime(answer: unknown, limits: JobLimits): boolean {
  if (!isRow(answer) || !Array.isArray(answer.jobs) || !answer.jobs.every(isRow)) return false;
  const jobs: readonly Row[] = answer.jobs;
  const known = answer.total_count === jobs.length && jobs.every((job) => job.status === 'completed');
  return known && jobs.some((job) => atLimit(job, limits));
}

/** What an item names of a failed run: `failed_job` and `failed_step`, the next ones as `failed_job_2` and so on. */
export function failedJobIds(jobs: RunJobs): Record<string, string> {
  return Object.fromEntries(
    jobs.named.flatMap(({ job, step }, index): [string, string][] => {
      const nth = index === 0 ? '' : `_${String(index + 1)}`;
      return [[`failed_job${nth}`, job], ...(step === null ? [] : [[`failed_step${nth}`, step] as [string, string]])];
    }),
  );
}

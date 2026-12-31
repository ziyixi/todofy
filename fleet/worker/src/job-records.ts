/**
 * The server's scheduled jobs as Home shows them (ops-v1 `jobs`, docs/jobs.md): the record that a job on the framework
 * leaves with each look, which the host report carries; and for a job of the day whose service keeps its own record (the
 * daily mail), the runs of its CronJob that Fleet saw, each a try at the day's work. Both also say when what failed had
 * begun (failureBegan).
 */
import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import {
  jobReport,
  newestSlot,
  nextSlot,
  REPORTED_SLOTS,
  type Job,
  type JobReport,
  type Slot,
} from '@ziyixi/worker-jobs';
import type { JobRun } from './job-runs.ts';
import { answersFor } from './apps.ts';

const HOUR_MS = 3_600_000;
/** What an ops-v1 status holds. */
const RECORDS_MAX = 16;
/** Their share of what Home reads of a status (32 KiB); beyond it every record tells fewer runs, the newest. */
const RECORDS_BYTES = 24_576;

// prettier-ignore
const DAY_JOBS: readonly Job[] = [
  // BEGIN service-catalog fleet-day-jobs
  { id: 'newsletter-daily', schedule: '0 6 * * *', timeZone: 'America/Los_Angeles', catchUp: 'latest', timeoutMinutes: 150, giveUpHours: 15 },
  // END service-catalog fleet-day-jobs
];

/** The newest runs of a CronJob, newest first. */
type RunsOf = (job: string, limit: number) => readonly JobRun[];
/** Looks a CronJob makes in one day at most, every one a run. */
const LOOKS_A_DAY = 24;

/** The records of the jobs whose app's status this is; Fleet's own status has those of every app without one. */
export function jobRecords(app: string, rows: readonly WorkloadObservation[], runs: RunsOf, now: number): JobReport[] {
  const own = rows.filter((row) => (app === 'fleet' ? !answersFor(row.app) : row.app === app));
  const records = own
    .flatMap((row): JobReport[] => {
      if (row.job !== undefined) return [row.job];
      const job = DAY_JOBS.find(({ id }) => id === row.workload_key);
      return job === undefined ? [] : [dayReport(job, runs(job.id, REPORTED_SLOTS * LOOKS_A_DAY), now)];
    })
    .slice(0, RECORDS_MAX);
  let kept = records;
  for (let runs = REPORTED_SLOTS - 1; runs > 0 && JSON.stringify(kept).length > RECORDS_BYTES; runs -= 1)
    kept = records.map(({ recent_runs: all = [], ...job }) => ({ ...job, recent_runs: all.slice(0, runs) }));
  return kept;
}

const ms = (time: string | undefined): number => Date.parse(time ?? '');

/**
 * When the last of what failed of the CronJobs `rows` had begun, for `last_failure_ms` (docs/service-catalog.md
 * `proof_hours`): most jobs run once a day, so a good repair shows only then. Undefined when that is not known of every
 * one: a CronJob without a record tries again all the time, and its repair shows within the usual time.
 */
export function failureBegan(rows: readonly WorkloadObservation[], records: readonly JobReport[]): number | undefined {
  const times = rows.map((row) => {
    const record = row.job ?? records.find(({ name }) => name === `jobs/${row.workload_key}`);
    return record === undefined ? NaN : failedTry(row, record);
  });
  const last = Math.max(...times);
  return Number.isFinite(last) ? last : undefined;
}

/**
 * When the last try that failed began. A run that is still open is tried again by the CronJob's looks, so that is the
 * last look; while one is going, whose end is open, only that the run had begun is sure. A run that was given up is not
 * tried any more: the looks after it have nothing to do, and one that fails says only that the job is late, until the
 * next run is due. A look at a job whose service keeps the record (`row.job` is absent) may fail without a try, when the
 * day has no more to try, so there the run counts.
 */
function failedTry(row: WorkloadObservation, record: JobReport): number {
  const due = ms(record.expected_run_time);
  const look = ms(row.last_schedule_time);
  const run = record.recent_runs?.find(({ state, error, create_time: at }) =>
    error === undefined ? state === 'succeeded' || ms(at) <= due : error.reason !== 'job_first_seen',
  );
  const over = run?.state === 'failed' && !(look >= ms(record.next_run_time));
  const tried = row.job !== undefined && (row.active_count ?? 0) === 0 && !over;
  return tried ? look : ms(run?.start_time ?? run?.create_time);
}

/** The job's last days, as far back as its CronJob's runs are known. */
function dayReport(job: Job, runs: readonly JobRun[], now: number): JobReport {
  const oldest = runs.at(-1)?.scheduled_at ?? Infinity;
  const slots: Slot[] = [];
  let at = newestSlot(job, now);
  while (at !== null && at >= oldest && slots.length < REPORTED_SLOTS) {
    const end = nextSlot(job, at) ?? Infinity;
    const day = at;
    slots.unshift(
      daySlot(job, day, runs.filter((run) => run.scheduled_at >= day && run.scheduled_at < end).reverse(), now),
    );
    at = newestSlot(job, at - 1);
  }
  return jobReport(job, slots, now);
}

/** One day from its runs, oldest first: done with the first that succeeded, given up when the day's time is over. */
function daySlot(job: Job, at: number, runs: readonly JobRun[], now: number): Slot {
  const success = runs.findIndex((run) => run.state === 'succeeded');
  const tries = success < 0 ? runs : runs.slice(0, success + 1);
  const last = tries.at(-1);
  const limit = at + job.giveUpHours * HOUR_MS;
  const slot = {
    at,
    next: at,
    tries: tries.length,
    started: tries[0]?.scheduled_at ?? 0,
    tried: last?.scheduled_at ?? 0,
    counts: {},
  };
  if (success >= 0) return { ...slot, state: 'done', code: '', ended: last?.finished_at ?? slot.tried };
  if (last?.state === 'running') return { ...slot, state: 'running', code: '', ended: 0 };
  if (now >= limit) return { ...slot, state: 'missed', code: last?.reason ?? 'job_too_late', ended: limit };
  return last === undefined
    ? { ...slot, state: 'owed', code: '', ended: 0 }
    : { ...slot, state: 'failed', code: last.reason ?? 'error', ended: last.finished_at ?? 0 };
}

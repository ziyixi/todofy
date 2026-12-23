/**
 * The runs of the host's scheduled jobs in the FleetState SQLite. A report carries only each CronJob's last scheduled
 * run (contracts/fleet-report-v1 `workload_inventory.jobs`); this keeps one row per run it saw, so a job's days and
 * durations can be shown. Two runs between two reports leave the earlier one without its end (`unseen`).
 */
import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { JobRun as WireJobRun } from '@ziyixi/proto/fleet/ui/v1/history_wire';

const DAY = 86_400_000;
/** Days a run is kept. */
export const RUNS_KEPT_DAYS = 90;
/** Runs one read returns of a job: the hourly jobs' 14 days fit. */
export const RUNS_READ_MAX = 400;
/** Jobs one read covers at most: as many as a report lists. */
export const JOBS_READ_MAX = 32;
/** The observer's own job: every report is a run of it, so its rows would only repeat that reports arrive. */
const OBSERVER_JOB = 'platform-observer';

export type RunState = 'running' | 'succeeded' | 'failed' | 'unseen';

export type JobRun = {
  job: string;
  scheduled_at: number;
  state: RunState;
  /** When the run succeeded, or when the first report after its failure was observed; null while it runs or unseen. */
  finished_at: number | null;
  /** The failed run's `last_failure` and `last_exit_code`, when the report names them. */
  reason: string | null;
  exit_code: number | null;
};

const ms = (time: string | undefined): number | null => {
  const at = Date.parse(time ?? '');
  return Number.isFinite(at) ? at : null;
};

/** How the run scheduled at `scheduled` stands in this observation. */
export function outcomeOf(row: WorkloadObservation, scheduled: number, observedAt: number): Omit<JobRun, 'job'> {
  const base = { scheduled_at: scheduled, reason: null, exit_code: null };
  const success = ms(row.last_success_time);
  if (success !== null && success >= scheduled) return { ...base, state: 'succeeded', finished_at: success };
  if (row.state !== 'degraded' || (row.active_count ?? 0) > 0) return { ...base, state: 'running', finished_at: null };
  return {
    scheduled_at: scheduled,
    state: 'failed',
    finished_at: observedAt,
    reason: row.last_failure ?? null,
    exit_code: row.last_exit_code ?? null,
  };
}

/** What a run still running becomes once a report names a later one: succeeded if the last success is its own. */
function overtaken(last: JobRun, row: WorkloadObservation, scheduled: number): Pick<JobRun, 'state' | 'finished_at'> {
  const success = ms(row.last_success_time);
  return success !== null && success >= last.scheduled_at && success < scheduled
    ? { state: 'succeeded', finished_at: success }
    : { state: 'unseen', finished_at: null };
}

export class JobRunStore {
  private readonly sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS job_runs (
      job TEXT NOT NULL, scheduled_at INTEGER NOT NULL, state TEXT NOT NULL, finished_at INTEGER, reason TEXT,
      exit_code INTEGER, PRIMARY KEY (job, scheduled_at)
    ) WITHOUT ROWID`);
  }

  /** One report's jobs: a row per run not seen before, and the end of the run that was still going. */
  ingest(jobs: readonly WorkloadObservation[], observedAt: number): void {
    for (const row of jobs) {
      const scheduled = ms(row.last_schedule_time);
      if (scheduled === null || row.state === 'unknown' || row.workload_key === OBSERVER_JOB) continue;
      const last = this.runs(row.workload_key, 1)[0];
      if (last && last.scheduled_at > scheduled) continue;
      const next = { job: row.workload_key, ...outcomeOf(row, scheduled, observedAt) };
      if (last?.scheduled_at === scheduled) {
        // A run that ended keeps its end: a later success is another run's (a manual retry), not this one's.
        if (last.state === 'running' && next.state !== 'running') this.write(next);
        continue;
      }
      if (last?.state === 'running') this.write({ ...last, ...overtaken(last, row, scheduled) });
      this.write(next);
      this.sql.exec(
        'DELETE FROM job_runs WHERE job=? AND scheduled_at<?',
        row.workload_key,
        observedAt - RUNS_KEPT_DAYS * DAY,
      );
    }
  }

  private write(run: JobRun): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO job_runs(job,scheduled_at,state,finished_at,reason,exit_code) VALUES (?,?,?,?,?,?)',
      run.job,
      run.scheduled_at,
      run.state,
      run.finished_at,
      run.reason,
      run.exit_code,
    );
  }

  /** The jobs with a run scheduled at or after `since`, the last to run first. */
  jobs(since: number, limit: number): string[] {
    return this.sql
      .exec<{
        job: string;
      }>(
        'SELECT job FROM job_runs WHERE scheduled_at>=? GROUP BY job ORDER BY MAX(scheduled_at) DESC LIMIT ?',
        since,
        limit,
      )
      .toArray()
      .map((row) => row.job);
  }

  /** A job's newest runs scheduled at or after `since`, newest first. */
  runs(job: string, limit: number, since = 0): JobRun[] {
    return this.sql
      .exec<JobRun>(
        'SELECT * FROM job_runs WHERE job=? AND scheduled_at>=? ORDER BY scheduled_at DESC LIMIT ?',
        job,
        since,
        limit,
      )
      .toArray();
  }
}

/** A run as the owner API's wire JSON. */
export function runView(run: JobRun): WireJobRun {
  return {
    name: `jobs/${run.job}/runs/${String(run.scheduled_at / 1000)}`,
    schedule_time: new Date(run.scheduled_at).toISOString(),
    state: run.state,
    ...(run.finished_at === null ? {} : { end_time: new Date(run.finished_at).toISOString() }),
    ...(run.reason === null ? {} : { failure: run.reason }),
    ...(run.exit_code === null ? {} : { exit_code: run.exit_code }),
  };
}

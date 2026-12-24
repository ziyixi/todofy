/**
 * The runs of the host's scheduled jobs in the FleetState SQLite, one row per run, so a job's days and durations can be
 * shown (contracts/fleet-report-v1 `workload_inventory.jobs`). A job on the framework (docs/jobs.md) looks far more often
 * than it works, so its runs are those of the record its last look left. Of any other CronJob a report carries only the
 * last scheduled run: two runs between two reports leave the earlier one without its end (`unseen`).
 */
import type { Job as JobRecord } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { JobRun as WireJobRun } from '@ziyixi/proto/fleet/ui/v1/history_wire';
import { OBSERVER_JOB, RUNS_READ_MAX } from './limits.ts';

const DAY = 86_400_000;
/** Days a run is kept. */
export const RUNS_KEPT_DAYS = 90;
/** Jobs one read covers at most: as many as a report lists. */
export const JOBS_READ_MAX = 32;

export type RunState = 'running' | 'succeeded' | 'failed' | 'unseen';

export type JobRun = {
  job: string;
  scheduled_at: number;
  state: RunState;
  /** When the run succeeded, or when the first report after its failure was observed; null while it runs or unseen, and
   * of one that its job gave up on. */
  finished_at: number | null;
  /** Why it failed: the code of the job's own record (while it runs, its last try's), else the report's `last_failure`. */
  reason: string | null;
  /** The report's `last_exit_code` of a failed run. */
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

/** What a record says of a scheduled time that passed before the job was there: none of its runs. */
const BEFORE_IT = 'job_first_seen';
const isBefore = (run: NonNullable<JobRecord['recent_runs']>[number]): boolean => run.error?.reason === BEFORE_IT;

/** The runs of a job's own record; a scheduled time that nothing was tried for yet is none. */
function recordedRuns(job: string, record: JobRecord): JobRun[] {
  return (record.recent_runs ?? []).flatMap((run): JobRun[] => {
    const at = ms(run.create_time);
    const reason = run.error?.reason ?? null;
    if (at === null || run.state === 'queued' || isBefore(run)) return [];
    const base = { job, scheduled_at: at, exit_code: null };
    // Between two tries it is under way too: its reason is why the last one failed.
    if (run.state === 'running') return [{ ...base, state: 'running', finished_at: null, reason }];
    if (run.state === 'succeeded')
      return [{ ...base, state: 'succeeded', finished_at: ms(run.end_time), reason: null }];
    // Given up: the time of that says nothing of how long a try took.
    return [{ ...base, state: 'failed', finished_at: null, reason }];
  });
}

const sameRun = (a: JobRun | undefined, b: JobRun): boolean =>
  a?.state === b.state && a.finished_at === b.finished_at && a.reason === b.reason;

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
      if (row.workload_key === OBSERVER_JOB) continue;
      if (row.job === undefined) this.ingestLast(row, observedAt);
      else this.ingestRecord(row.workload_key, row.job, observedAt);
    }
  }

  /** The last scheduled run of a CronJob that leaves no record. */
  private ingestLast(row: WorkloadObservation, observedAt: number): void {
    const scheduled = ms(row.last_schedule_time);
    if (scheduled === null || row.state === 'unknown') return;
    const last = this.runs(row.workload_key, 1)[0];
    if (last && last.scheduled_at > scheduled) return;
    const next = { job: row.workload_key, ...outcomeOf(row, scheduled, observedAt) };
    if (last?.scheduled_at === scheduled) {
      // A run that ended keeps its end: a later success is another run's (a manual retry), not this one's.
      if (last.state === 'running' && next.state !== 'running') this.write(next);
      return;
    }
    if (last?.state === 'running') this.write({ ...last, ...overtaken(last, row, scheduled) });
    this.write(next);
    this.expire(row.workload_key, observedAt);
  }

  /**
   * The runs of a job's own record. What is kept between them were looks, written while a report had no record; but at a
   * time from before the job was there it is a run of the CronJob that did this work until then, so it stays.
   */
  private ingestRecord(job: string, record: JobRecord, observedAt: number): void {
    const told = record.recent_runs ?? [];
    const times = told.map((run) => ms(run.create_time)).filter((at) => at !== null);
    if (times.length === 0) return;
    // A monthly job's record goes back further than what is kept.
    const oldest = Math.max(Math.min(...times), observedAt - RUNS_KEPT_DAYS * DAY);
    const kept = new Map(this.runs(job, RUNS_READ_MAX, oldest).map((run) => [run.scheduled_at, run]));
    const runs = recordedRuns(job, record).filter((run) => run.scheduled_at >= oldest);
    const fresh = runs.some((run) => !kept.has(run.scheduled_at));
    for (const run of runs) {
      if (!sameRun(kept.get(run.scheduled_at), run)) this.write(run);
      kept.delete(run.scheduled_at);
    }
    for (const run of told.filter(isBefore)) kept.delete(ms(run.create_time) ?? 0);
    for (const at of kept.keys()) this.sql.exec('DELETE FROM job_runs WHERE job=? AND scheduled_at=?', job, at);
    if (!fresh) return;
    // The record tells no more how a run ended that is older than its oldest one.
    this.sql.exec("UPDATE job_runs SET state='unseen' WHERE job=? AND scheduled_at<? AND state='running'", job, oldest);
    this.expire(job, observedAt);
  }

  private expire(job: string, observedAt: number): void {
    this.sql.exec('DELETE FROM job_runs WHERE job=? AND scheduled_at<?', job, observedAt - RUNS_KEPT_DAYS * DAY);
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

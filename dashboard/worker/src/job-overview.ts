/**
 * Every scheduled job of the applications (dashboard.ui.v1 JobOverview; docs/jobs.md): what each app.toml declares, with
 * the record its application's last ops-v1 status held, and Home's own. A job on the VPS has no status of its own: Fleet
 * reports what it saw of it. A job nobody answers for keeps its row without a record, so it cannot go missing unseen.
 * A record is as old as the look that wrote it. One of a job that looks no more says "not late" for ever, so a record
 * whose next run should be over by now makes the job late here.
 * Pure: the caller reads the status documents and HomeState's KV, and calls nothing.
 */
import type { Job } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import type { DeclaredJob as JobRow, JobOverview } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import type { StatusDoc } from './docs.ts';

const MINUTE_MS = 60_000;
/** As the jobs judge it (docs/jobs.md): late two hours and one timeout after the scheduled time. */
const LATE_AFTER_MS = 120 * MINUTE_MS;

/** A job as it is declared: a public app's in registry-jobs.ts, a private one's in the registration (private-jobs.ts). */
export type DeclaredJob = Omit<JobRow, 'job' | 'read_time'>;

interface Told {
  readonly job: Job;
  readonly at: number;
}

/** The record, late when the run after it should be over too: nothing looked since. */
function asOf(job: Job, timeoutMinutes: number, now: number): Job {
  const next = Date.parse(job.next_run_time ?? '');
  return now > next + LATE_AFTER_MS + timeoutMinutes * MINUTE_MS ? { ...job, late: true } : job;
}

export function jobOverview(
  jobs: readonly DeclaredJob[],
  statuses: Readonly<Record<string, StatusDoc>>,
  own: readonly Job[],
  now: number,
): JobOverview {
  const told = new Map<string | undefined, Told>(own.map((job) => [job.name, { job, at: now }]));
  for (const { status, status_at: at } of Object.values(statuses))
    for (const job of status?.jobs ?? []) told.set(job.name, { job, at: at ?? now });
  return {
    name: 'jobOverview',
    jobs: jobs.map((declared) => {
      const known = told.get(`jobs/${declared.id}`);
      if (known === undefined) return declared;
      const job = asOf(known.job, declared.timeout_minutes, now);
      return { ...declared, read_time: new Date(known.at).toISOString(), job };
    }),
  };
}

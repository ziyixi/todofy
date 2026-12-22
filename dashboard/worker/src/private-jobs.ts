/** The private apps' scheduled jobs in the private registration: the same rows as registry-jobs.ts, checked. */
import type { DeclaredJob } from './job-overview.ts';

/** At most this many: with the public ones they stay within what GetJobOverview answers. */
const PRIVATE_JOBS_MAX = 32;

const ID = /^[a-z][a-z0-9-]{0,63}$/;
/** Five cron fields and an IANA time zone, as tools/service-catalog/scheduled_jobs.py checks them where they are declared. */
const SCHEDULE = /^[0-9*,/-]{1,64}(?: [0-9*,/-]{1,64}){4}$/;
const ZONE = /^[A-Za-z0-9_+/-]{1,64}$/;

const whole = (value: unknown, most: number): boolean =>
  Number.isInteger(value) && Number(value) > 0 && Number(value) <= most;

const CHECKS: Readonly<Record<keyof DeclaredJob, (value: unknown) => boolean>> = {
  id: (value) => typeof value === 'string' && ID.test(value),
  entry: (value) => typeof value === 'string',
  title: (value) => typeof value === 'string' && value !== '' && value.length <= 40,
  schedule: (value) => typeof value === 'string' && SCHEDULE.test(value),
  time_zone: (value) => typeof value === 'string' && ZONE.test(value),
  timeout_minutes: (value) => whole(value, 24 * 60),
  give_up_hours: (value) => whole(value, 7 * 24),
};

/** Whether these are rows of jobs: each once, none a public one, and each of an entry of the registration. */
export function arePrivateJobs(
  rows: unknown,
  entries: ReadonlySet<unknown>,
  publicIds: ReadonlySet<string>,
): rows is readonly DeclaredJob[] {
  if (!Array.isArray(rows) || rows.length > PRIVATE_JOBS_MAX) return false;
  const seen = new Set<unknown>(publicIds);
  return rows.every((row: unknown) => {
    if (row === null || typeof row !== 'object') return false;
    const job = row as Readonly<Record<string, unknown>>;
    if (Object.keys(job).length !== Object.keys(CHECKS).length || seen.has(job.id) || !entries.has(job.entry))
      return false;
    seen.add(job.id);
    return Object.entries(CHECKS).every(([key, valid]) => valid(job[key]));
  });
}

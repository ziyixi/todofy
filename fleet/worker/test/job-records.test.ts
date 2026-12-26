import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { describe, expect, it } from 'vitest';
import { jobRecords } from '../src/job-records.ts';
import type { JobRun } from '../src/job-runs.ts';

const HOUR = 3_600_000;
/** 11:00 in Los Angeles, five hours after the day's mail is due. */
const NOW = Date.parse('2026-12-22T19:00:00Z');
const at = (time: string): number => Date.parse(time);

const row = (key: string, app: string, job?: WorkloadObservation['job']): WorkloadObservation => ({
  workload_key: key,
  state: 'ready',
  readiness_probe: false,
  app,
  ...(job === undefined ? {} : { job }),
});
const run = (time: string, state: JobRun['state'], over: Partial<JobRun> = {}): JobRun => ({
  job: 'newsletter-daily',
  scheduled_at: at(time),
  state,
  finished_at: state === 'succeeded' || state === 'failed' ? at(time) + HOUR / 2 : null,
  reason: null,
  exit_code: null,
  ...over,
});
const none = () => [];
const mail = [row('newsletter-daily', 'newsletter')];
const days = (runs: JobRun[], now = NOW) => jobRecords('newsletter', mail, () => runs, now)[0];

describe("the records of the server's jobs", () => {
  it('are what the jobs left, each in the status of its app and the others in Fleet’s own', () => {
    const backup = { name: 'jobs/platform-backup', late: true };
    const rows = [row('platform-backup', 'platform', backup), row('platform-observer', 'platform'), ...mail];
    expect(jobRecords('fleet', rows, none, NOW)).toEqual([backup]);
    expect(jobRecords('codex-gateway', rows, none, NOW)).toEqual([]);
    expect(jobRecords('newsletter', rows, none, NOW).map((job) => job.name)).toEqual(['jobs/newsletter-daily']);
    // Once the daily mail leaves a record of its own, that is the one.
    const own = { name: 'jobs/newsletter-daily', late: false, recent_runs: [] };
    expect(jobRecords('newsletter', [row('newsletter-daily', 'newsletter', own)], none, NOW)).toEqual([own]);
  });

  it('stay within what a status holds', () => {
    const runs = Array.from({ length: 8 }, (_, n) => ({ name: `operations/${'x'.repeat(180)}-${String(n)}` }));
    const rows = Array.from({ length: 20 }, (_, n) =>
      row(`job-${String(n)}`, 'x', { name: `jobs/job-${String(n)}`, late: false, recent_runs: runs }),
    );
    expect(jobRecords('fleet', rows.slice(0, 3), none, NOW)[0]?.recent_runs).toHaveLength(8);
    const many = jobRecords('fleet', rows, none, NOW);
    expect(many).toHaveLength(16);
    expect(JSON.stringify(many).length).toBeLessThanOrEqual(24_576);
    expect(many[0]).toEqual({ name: 'jobs/job-0', late: false, recent_runs: runs.slice(0, 7) });
  });

  it('tell each day of the daily mail by the runs of its CronJob, the newest first', () => {
    const record = days([
      run('2026-12-22T16:00:00Z', 'succeeded'),
      run('2026-12-22T15:00:00Z', 'succeeded'),
      run('2026-12-22T14:00:00Z', 'failed', { reason: 'error', exit_code: 1 }),
      ...Array.from({ length: 15 }, (_, n) =>
        run(new Date(at('2026-12-22T04:00:00Z') - n * HOUR).toISOString(), 'failed', { reason: 'oom_killed' }),
      ),
    ]);
    expect(record).toMatchObject({ late: false, next_run_time: '2026-12-23T14:00:00.000Z' });
    expect(record?.recent_runs).toMatchObject([
      {
        state: 'succeeded',
        attempt_count: 2,
        create_time: '2026-12-22T14:00:00.000Z',
        end_time: '2026-12-22T15:30:00.000Z',
      },
      { state: 'failed', attempt_count: 15, error: { reason: 'oom_killed', retryable: false } },
    ]);
  });

  it('tell a day under way, one between two tries, one nothing started and one that was given up', () => {
    const newest = (runs: JobRun[], now?: number) => days(runs, now)?.recent_runs?.[0];
    const yesterday = run('2026-12-21T14:00:00Z', 'succeeded');
    expect(newest([run('2026-12-22T14:00:00Z', 'running'), yesterday])).toMatchObject({ state: 'running' });
    expect(newest([run('2026-12-22T14:00:00Z', 'failed', { reason: 'error' }), yesterday])).toMatchObject({
      state: 'running',
      error: { reason: 'error', retryable: true },
    });
    expect(newest([yesterday])).toMatchObject({ state: 'queued', attempt_count: 0 });
    expect(days([yesterday])?.late).toBe(true);
    const night = at('2026-12-23T06:00:00Z');
    expect(newest([yesterday], night)).toMatchObject({ state: 'failed', error: { reason: 'job_too_late' } });
    expect(days([])?.recent_runs).toEqual([]);
  });
});

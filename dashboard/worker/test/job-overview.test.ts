/**
 * Home's page of scheduled jobs (src/job-overview.ts) over the jobs the app.toml files declare: every one has its row,
 * with the record its application's last status held, whichever application's status that is.
 */
import type { Job } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import { JobOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/job_overview_pb';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import type { StatusDoc } from '../src/docs.ts';
import { jobOverview } from '../src/job-overview.ts';
import { DECLARED_JOBS } from '../src/registry-jobs.ts';
import { REGISTRY } from '../src/registry.ts';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const READ = Date.parse('2026-11-29T11:30:00.000Z');

const record = (id: string, late = false): Job => ({
  name: `jobs/${id}`,
  next_run_time: '2026-11-30T05:25:00.000Z',
  expected_run_time: '2026-11-29T05:25:00.000Z',
  late,
  recent_runs: [
    {
      name: `operations/${id}-20261129t0525`,
      kind: id,
      state: 'succeeded',
      create_time: '2026-11-29T05:25:00.000Z',
      start_time: '2026-11-29T05:25:01.000Z',
      end_time: '2026-11-29T05:25:09.000Z',
      counters: { objects: 3 },
      attempt_count: 1,
    },
  ],
});

function doc(jobs?: Job[]): StatusDoc {
  const status = (jobs === undefined ? {} : { jobs }) as unknown as OpsStatus;
  return { checked_at: READ, ok: true, error: null, consecutive_failures: 0, status, status_at: READ };
}

describe('the jobs of the applications', () => {
  it('are all declared ones, each of an application in the registry', () => {
    const { jobs } = jobOverview(DECLARED_JOBS, {}, [], NOW);
    expect(jobs.map((job) => job.id)).toEqual(DECLARED_JOBS.map((job) => job.id));
    expect(new Set(jobs.map((job) => job.id)).size).toBe(jobs.length);
    const entries = new Set(REGISTRY.entries.map((entry) => entry.id));
    expect(jobs.filter((job) => !entries.has(job.entry))).toEqual([]);
    expect(jobs.some((job) => 'job' in job || 'read_time' in job)).toBe(false);
  });

  it("carry the record of a status and Home's own, and stay without one when none has it", () => {
    const overview = jobOverview(
      DECLARED_JOBS,
      // Fleet tells of the jobs on the VPS; an application of an older release says nothing of jobs.
      { links: doc([record('links-backup', true)]), fleet: doc([record('platform-backup')]), tasks: doc() },
      [record('home-backup')],
      NOW,
    );
    // As the owner API writes it, which shortens the times.
    expect(fromWire(JobOverviewSchema, overview, { strict: true }).message.jobs).toHaveLength(DECLARED_JOBS.length);
    const told = overview.jobs.filter((job) => job.job !== undefined).map((job) => [job.id, job.read_time]);
    expect(told).toEqual(
      expect.arrayContaining([
        ['home-backup', '2026-11-29T12:00:00.000Z'],
        ['platform-backup', '2026-11-29T11:30:00.000Z'],
        ['links-backup', '2026-11-29T11:30:00.000Z'],
      ]),
    );
    expect(told).toHaveLength(3);
    expect(overview.jobs.find((job) => job.id === 'links-backup')?.job).toEqual(record('links-backup', true));
  });

  it('are late once the run after an old record should be over: nothing has looked since', () => {
    // The day after at 05:25, two hours, and the 120 minutes the job may take.
    const late = (time: string) => {
      const { jobs } = jobOverview(DECLARED_JOBS, { links: doc([record('links-backup')]) }, [], Date.parse(time));
      return jobs.find((job) => job.id === 'links-backup')?.job?.late;
    };
    expect([late('2026-11-30T09:25:00Z'), late('2026-11-30T09:25:01Z')]).toEqual([false, true]);
  });
});

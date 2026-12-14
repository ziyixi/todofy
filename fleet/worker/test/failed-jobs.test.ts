import { describe, expect, it } from 'vitest';
import appsFixture from '../../../contracts/fleet-report-v1/fixtures/workload_apps.json';
import failureFixture from '../../../contracts/fleet-report-v1/fixtures/workload_job_failure.json';
import { statusSnapshot } from '../src/health.ts';
import { parseReport } from '../src/report.ts';

const NOW = Date.parse('2026-10-03T00:00:00Z');
const read = (value: unknown) => parseReport(JSON.stringify(value), 'vps', '1', NOW);
/** The metrics of an app's `workload_job_failed` signal for a report, or undefined without one. */
const failedJobs = (report: unknown, app: string) =>
  statusSnapshot(app, read(report), NOW, NOW, { publicHost: 'h' }).signals.find(
    (item) => item.code === 'workload_job_failed',
  )?.metrics;

describe('Failed job names', () => {
  it('names the failed jobs on workload_job_failed within the 12 metrics a signal has, counting them all', () => {
    const keys = Array.from({ length: 13 }, (_, index) => `stray-job-${String(index).padStart(2, '0')}`);
    const jobs = [
      { workload_key: 'a-ready', state: 'ready' },
      ...keys.map((key) => ({ workload_key: key, state: 'degraded' })),
    ];
    const inventory = {
      state: 'observed',
      workloads: [],
      jobs: jobs.map((job) => ({ ...job, readiness_probe: false })),
    };
    const named = keys.slice(0, 11).map((key) => [`job_${key.replace(/-/g, '_')}`, 1]);
    expect(failedJobs({ ...appsFixture, workload_inventory: inventory }, 'fleet')).toEqual({
      count: 13,
      ...Object.fromEntries(named),
    });
  });
  it('says why a failed job ended in its name, with the exit code as the value', () => {
    expect(failedJobs(failureFixture, 'sample')).toEqual({ count: 1, job_sample_backup_oom_killed: 137 });
    const [job] = failureFixture.workload_inventory.jobs;
    const withJobs = (...jobs: object[]) => ({
      ...failureFixture,
      workload_inventory: { ...failureFixture.workload_inventory, jobs },
    });
    // A deadline leaves no exit code; an alias too long to carry the reason keeps its plain name.
    const deadline = { ...job, last_failure: 'deadline_exceeded', last_exit_code: undefined };
    const long = 'sample-' + 'x'.repeat(25);
    expect(failedJobs(withJobs(deadline, { ...deadline, workload_key: long }), 'sample')).toEqual({
      count: 2,
      job_sample_backup_deadline_exceeded: 1,
      [`job_${long.replace(/-/g, '_')}`]: 1,
    });
    expect(() => read(withJobs({ ...job, last_failure: 'OOMKilled' }))).toThrow('invalid_report');
    expect(() => read(withJobs({ ...job, last_exit_code: 256 }))).toThrow('invalid_report');
  });
});

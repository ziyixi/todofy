import { describe, expect, it } from 'vitest';
import appsFixture from '../../../contracts/fleet-report-v1/fixtures/workload_apps.json';
import failureFixture from '../../../contracts/fleet-report-v1/fixtures/workload_job_failure.json';
import type { App } from '../src/apps.ts';
import { statusSnapshot } from '../src/health.ts';
import { parseReport } from '../src/report.ts';

const NOW = Date.parse('2026-10-03T00:00:00Z');
const read = (value: unknown) => parseReport(JSON.stringify(value), 'vps', '1', NOW);
/** The metrics of an app's `workload_job_failed` signal for a report, or undefined without one. */
const failedJobs = (report: unknown, app: App) =>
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
    const named = keys.slice(0, 10).map((key) => [`job_${key.replace(/-/g, '_')}`, 1]);
    expect(failedJobs({ ...appsFixture, workload_inventory: inventory }, 'fleet')).toEqual({
      count: 13,
      ...Object.fromEntries(named),
    });
  });
  it('says why a failed job ended in its name, with the exit code as the value', () => {
    expect(failedJobs(failureFixture, 'fleet')).toEqual({ count: 1, job_sample_backup_oom_killed: 137 });
    const [job] = failureFixture.workload_inventory.jobs;
    const withJobs = (...jobs: object[]) => ({
      ...failureFixture,
      workload_inventory: { ...failureFixture.workload_inventory, jobs },
    });
    // A deadline leaves no exit code; an alias too long to carry the reason keeps its plain name.
    const deadline = { ...job, last_failure: 'deadline_exceeded', last_exit_code: undefined };
    const long = 'sample-' + 'x'.repeat(25);
    expect(failedJobs(withJobs(deadline, { ...deadline, workload_key: long }), 'fleet')).toEqual({
      count: 2,
      job_sample_backup_deadline_exceeded: 1,
      [`job_${long.replace(/-/g, '_')}`]: 1,
    });
    expect(() => read(withJobs({ ...job, last_failure: 'OOMKilled' }))).toThrow('invalid_report');
    expect(() => read(withJobs({ ...job, last_exit_code: 256 }))).toThrow('invalid_report');
  });
  it("adds the reason that the job's own record gives, and leaves its name as it was", () => {
    const [job] = failureFixture.workload_inventory.jobs;
    const run = (day: number, state: string, reason?: string) => ({
      name: `operations/sample-202610${String(day).padStart(2, '0')}t1120`,
      kind: 'sample',
      state,
      ...(reason === undefined ? {} : { error: { reason, retryable: state === 'running' } }),
    });
    const failed = (alias: string, ...recent: object[]) => ({
      ...job,
      workload_key: alias,
      last_failure: 'error',
      last_exit_code: 1,
      job: { name: `jobs/${alias}`, late: true, recent_runs: recent },
    });
    const metrics = (...jobs: object[]) =>
      failedJobs({ ...failureFixture, workload_inventory: { ...failureFixture.workload_inventory, jobs } }, 'fleet');
    // The run of today has not started: the one before says why. A run that went well since ends an older reason.
    expect(
      metrics(
        failed('sample-a', run(3, 'queued'), run(2, 'failed', 'model_unusable'), run(1, 'failed', 'older_reason')),
        failed('sample-b', run(3, 'running', 'model_unusable')),
        failed('sample-c', run(3, 'succeeded'), run(2, 'failed', 'older_reason')),
        failed('sample-d', run(3, 'failed', 'x'.repeat(42))),
      ),
    ).toEqual({
      count: 4,
      job_sample_a_error: 1,
      job_sample_b_error: 1,
      job_sample_c_error: 1,
      job_sample_d_error: 1,
      reason_model_unusable: 2,
    });
    // The names come first: ten of them leave no room, but for the time (every run here has one).
    const timed = { ...run(3, 'failed', 'model_unusable'), create_time: '2026-10-02T11:20:00Z' };
    const many = Array.from({ length: 11 }, (_, index) => failed(`sample-${String(index).padStart(2, '0')}`, timed));
    expect(Object.keys(metrics(...many) ?? {})).toHaveLength(12);
    expect(metrics(...many)).toHaveProperty('last_failure_ms');
    expect(metrics(...many)).not.toHaveProperty('reason_model_unusable');
  });

  describe('says when the last of what failed had begun', () => {
    const [job] = failureFixture.workload_inventory.jobs;
    /** The run of a day's 11:20, first tried five minutes later. */
    const run = (day: number, state: string, reason?: string) => ({
      name: `operations/sample-2026100${String(day)}t1120`,
      kind: 'sample',
      state,
      create_time: `2026-10-0${String(day)}T11:20:00Z`,
      ...(state === 'queued' ? {} : { start_time: `2026-10-0${String(day)}T11:25:00Z` }),
      ...(reason === undefined ? {} : { error: { reason, retryable: state === 'running' } }),
    });
    const LOOK = '2026-10-02T23:25:00Z';
    /** A job of every day whose hourly look of 23:25 failed, on the evening of the 2nd. */
    const failed = (recent: object[], row: object = {}, record: object = {}) => ({
      ...job,
      workload_key: 'sample',
      last_schedule_time: LOOK,
      job: {
        name: 'jobs/sample',
        expected_run_time: '2026-10-02T11:20:00Z',
        late: true,
        recent_runs: recent,
        ...record,
      },
      ...row,
    });
    const began = (...jobs: object[]) => {
      const inventory = { ...failureFixture.workload_inventory, jobs };
      const at = failedJobs({ ...failureFixture, workload_inventory: inventory }, 'fleet')?.last_failure_ms;
      return at === undefined ? undefined : new Date(at).toISOString().replace('.000Z', 'Z');
    };
    const done = run(1, 'succeeded');
    const open = run(2, 'running', 'model_unusable');
    const givenUp = run(2, 'failed', 'model_unusable');

    it.each([
      ['the last look, which tried the open run again', failed([open, done]), LOOK],
      ['the run, while a look at it goes on', failed([open, done], { active_count: 1 }), '2026-10-02T11:25:00Z'],
      ['a run that was given up, whatever later looks say', failed([givenUp, done]), '2026-10-02T11:25:00Z'],
      ['one given up before its first try', failed([{ ...givenUp, start_time: undefined }]), '2026-10-02T11:20:00Z'],
      ['the last look, when none got as far as a due run', failed([run(2, 'queued'), done]), LOOK],
      [
        'the run given up yesterday, before the new one is due',
        failed([run(2, 'queued'), run(1, 'failed', 'x')], {}, { expected_run_time: '2026-10-01T11:20:00Z' }),
        '2026-10-01T11:25:00Z',
      ],
      ['a look that failed by itself after the work was done', failed([run(2, 'succeeded')]), LOOK],
      [
        'the last look, when the next run came due and no look at it got as far as a record',
        failed([givenUp, done], {}, { next_run_time: '2026-10-02T23:20:00Z' }),
        LOOK,
      ],
      [
        'the run that was given up, before the next one is due',
        failed([givenUp, done], {}, { next_run_time: '2026-10-03T11:20:00Z' }),
        '2026-10-02T11:25:00Z',
      ],
      ['nothing before the job was there', failed([run(2, 'failed', 'job_first_seen')]), LOOK],
      ['nothing while the first look goes on', failed([], { active_count: 1 }), undefined],
      ['nothing without a record, which tries again soon', failed([], { job: undefined }), undefined],
    ])('%s', (_case, row, expected) => {
      expect(began(row)).toBe(expected);
    });

    it('takes the newest of several, and says nothing when one of them has no record', () => {
      const old = failed([givenUp], { workload_key: 'other' });
      expect(began(old, failed([open]))).toBe(LOOK);
      expect(began(failed([], { workload_key: 'delivery', job: undefined }), old)).toBeUndefined();
    });
  });
});

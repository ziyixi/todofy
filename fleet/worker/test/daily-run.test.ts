import { describe, expect, it } from 'vitest';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { statusSnapshot, type StatusView } from '../src/health.ts';
import { parseReport } from '../src/report.ts';

// 17:00 in Los Angeles on 2026-10-02, whose edition was due at 09:30.
const NOW = Date.parse('2026-10-03T00:00:00Z');
const DAY = '2026-10-02';
const JOB = { workload_key: 'newsletter-daily', state: 'degraded', readiness_probe: false, app: 'newsletter' };
const STOPPED = {
  issue_date: DAY,
  state: 'blocked',
  reason: 'no_publishable_content',
  step_error: 'invalid_output',
  failed_steps: 9,
};

/** The metrics of one Newsletter signal for a report whose newest edition is the day before's. */
function metrics(code: string, daily_run?: object, jobs: object[] = [JOB]): Record<string, number> | undefined {
  const report = {
    ...fixture,
    newsletter: {
      ...fixture.newsletter,
      latest_delivery_state: 'provider_accepted',
      latest_delivery_time: '2026-10-01T14:00:00Z',
      ...(daily_run === undefined ? {} : { daily_run }),
    },
    workload_inventory: { state: 'observed', workloads: [], jobs },
  };
  const read = parseReport(JSON.stringify(report), 'vps', '1', NOW);
  const status = statusSnapshot('newsletter', read, NOW, NOW, { publicHost: 'fleet.example.test' });
  return status.signals.find((item) => item.code === code)?.metrics;
}

describe("The daily run's end on Newsletter's warnings", () => {
  const LATE = 'newsletter_delivery_overdue';
  const JOB_FAILED = 'workload_job_failed';

  it('names why the run stopped and what most of its steps failed with', () => {
    const end = { run_no_publishable_content: 1, step_invalid_output: 9 };
    expect(metrics(LATE, STOPPED)).toEqual({ daily_job_failed: 1, ...end });
    expect(metrics(JOB_FAILED, STOPPED)).toEqual({ count: 1, job_newsletter_daily: 1, ...end });
  });

  it('gives the state of a run that has no reason', () => {
    const running = { issue_date: DAY, state: 'editing', failed_steps: 0 };
    expect(metrics(LATE, running, [])).toEqual({ run_editing: 1 });
    // A finished run did not stop: the job failed for a reason of its own.
    expect(metrics(JOB_FAILED, { issue_date: DAY, state: 'ready' })).toEqual({ count: 1, job_newsletter_daily: 1 });
  });

  it('says when the due day has no run, and nothing for a later one or an older engine', () => {
    expect(metrics(LATE, { ...STOPPED, issue_date: '2026-10-01' }, [])).toEqual({ run_missing: 1 });
    expect(metrics(LATE, { ...STOPPED, issue_date: '2026-10-03' }, [])).toEqual({});
    expect(metrics(LATE, undefined, [])).toEqual({});
  });

  it('says when the edition that is due should have begun, from the record of its job', () => {
    const jobs = ['2026-10-03', '2026-10-02', '2026-10-01'].map((day) => ({
      name: `operations/newsletter-daily-${day.replaceAll('-', '')}t1300`,
      kind: 'newsletter-daily',
      state: 'running',
      create_time: `${day}T13:00:00.000Z`,
    }));
    const late = (now: string, delivered = '2026-10-01T14:00:00Z') => {
      const newsletter = { ...fixture.newsletter, latest_delivery_state: 'provider_accepted' };
      const report = { ...fixture, newsletter: { ...newsletter, latest_delivery_time: delivered } };
      const at = Date.parse(now);
      const read = parseReport(JSON.stringify(report), 'vps', '1', NOW);
      const view = { publicHost: 'fleet.example.test', jobs: [{ name: 'jobs/newsletter-daily', recent_runs: jobs }] };
      return statusSnapshot('newsletter', read, at, at, view as StatusView).signals.find(({ code }) => code === LATE)
        ?.metrics.last_failure_ms;
    };
    expect(late('2026-10-02T17:00:00Z')).toBe(Date.parse('2026-10-02T13:00:00Z'));
    // The next day's run is under way and not late yet: that is no new failure before 09:30.
    expect(late('2026-10-03T14:00:00Z')).toBe(Date.parse('2026-10-02T13:00:00Z'));
    expect(late('2026-10-03T17:00:00Z')).toBe(Date.parse('2026-10-03T13:00:00Z'));
  });

  it('counts the day, not the last look, as what failed: a look may have no more to try that day', () => {
    const began = (state: string, retryable: boolean) => {
      const run = {
        name: 'operations/newsletter-daily-20261002t1300',
        kind: 'newsletter-daily',
        state,
        create_time: '2026-10-02T13:00:00.000Z',
        start_time: '2026-10-02T13:00:00.000Z',
        error: { reason: 'error', retryable },
      };
      const jobs = [{ ...JOB, last_schedule_time: '2026-10-02T23:00:00Z' }];
      const report = { ...fixture, workload_inventory: { state: 'observed', workloads: [], jobs } };
      const read = parseReport(JSON.stringify(report), 'vps', '1', NOW);
      const view = { publicHost: 'fleet.example.test', jobs: [{ name: 'jobs/newsletter-daily', recent_runs: [run] }] };
      const { signals } = statusSnapshot('newsletter', read, NOW, NOW, view as StatusView);
      return signals.find(({ code }) => code === JOB_FAILED)?.metrics.last_failure_ms;
    };
    const day = Date.parse('2026-10-02T13:00:00Z');
    expect([began('running', true), began('failed', false)]).toEqual([day, day]);
  });

  it('refuses anything but the fixed codes', () => {
    for (const change of [{ reason: 'Synthetic private text' }, { issue_date: 'today' }, { body: 'x' }])
      expect(() => metrics(LATE, { ...STOPPED, ...change })).toThrow('invalid_report');
  });
});

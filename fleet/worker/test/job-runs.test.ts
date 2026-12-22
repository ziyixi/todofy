import { DatabaseSync } from 'node:sqlite';
import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { describe, expect, it } from 'vitest';
import { JobRunStore, RUNS_KEPT_DAYS, runView } from '../src/job-runs.ts';

const MINUTE = 60_000;
const NINE = Date.parse('2026-12-01T09:00:00Z');
const iso = (at: number): string => new Date(at).toISOString();

function store(): JobRunStore {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: (string | number | null)[]) {
      const statement = db.prepare(query);
      if (query.startsWith('SELECT')) return { toArray: () => statement.all(...bindings).map((row) => ({ ...row })) };
      statement.run(...bindings);
      return { toArray: () => [] };
    },
  };
  return new JobRunStore(sql as unknown as SqlStorage);
}

const job = (over: Partial<WorkloadObservation>): WorkloadObservation => ({
  workload_key: 'nightly',
  state: 'ready',
  readiness_probe: false,
  active_count: 0,
  ...over,
});

describe('the runs of scheduled jobs', () => {
  it('keeps a run from its start to its own end', () => {
    const runs = store();
    const started = { last_schedule_time: iso(NINE), last_success_time: iso(NINE - 24 * 60 * MINUTE) };
    runs.ingest([job({ ...started, active_count: 1 })], NINE + MINUTE);
    expect(runs.runs('nightly', 5)).toMatchObject([{ scheduled_at: NINE, state: 'running', finished_at: null }]);
    runs.ingest([job({ ...started, last_success_time: iso(NINE + 7 * MINUTE) })], NINE + 10 * MINUTE);
    expect(runs.runs('nightly', 5)).toMatchObject([
      { scheduled_at: NINE, state: 'succeeded', finished_at: NINE + 7 * MINUTE },
    ]);
  });

  it('keeps a failure and its reason after a later manual run succeeds', () => {
    const runs = store();
    const failed = job({
      state: 'degraded',
      last_schedule_time: iso(NINE),
      last_failure: 'oom_killed',
      last_exit_code: 137,
    });
    runs.ingest([failed], NINE + 5 * MINUTE);
    runs.ingest(
      [job({ last_schedule_time: iso(NINE), last_success_time: iso(NINE + 60 * MINUTE) })],
      NINE + 61 * MINUTE,
    );
    expect(runs.runs('nightly', 5)).toEqual([
      {
        job: 'nightly',
        scheduled_at: NINE,
        state: 'failed',
        finished_at: NINE + 5 * MINUTE,
        reason: 'oom_killed',
        exit_code: 137,
      },
    ]);
  });

  it('settles a run that a later one overtook between two reports', () => {
    const runs = store();
    const at = (index: number): number => NINE + index * 5 * MINUTE;
    runs.ingest([job({ active_count: 1, last_schedule_time: iso(at(0)) })], at(0) + MINUTE);
    runs.ingest(
      [job({ active_count: 1, last_schedule_time: iso(at(1)), last_success_time: iso(at(0) + 2 * MINUTE) })],
      at(1) + MINUTE,
    );
    // Neither the end of the run at 1 nor a success since: nothing says how it ended.
    runs.ingest(
      [job({ active_count: 1, last_schedule_time: iso(at(3)), last_success_time: iso(at(0) + 2 * MINUTE) })],
      at(3) + MINUTE,
    );
    expect(runs.runs('nightly', 5).map((run) => [run.scheduled_at, run.state])).toEqual([
      [at(3), 'running'],
      [at(1), 'unseen'],
      [at(0), 'succeeded'],
    ]);
  });

  it('ignores a job that never ran, an unreadable one and an older report', () => {
    const runs = store();
    runs.ingest([job({}), job({ workload_key: 'dark', state: 'unknown', last_schedule_time: iso(NINE) })], NINE);
    expect([...runs.runs('nightly', 5), ...runs.runs('dark', 5)]).toEqual([]);
    runs.ingest([job({ active_count: 1, last_schedule_time: iso(NINE) })], NINE);
    runs.ingest([job({ active_count: 1, last_schedule_time: iso(NINE - MINUTE) })], NINE);
    expect(runs.runs('nightly', 5)).toHaveLength(1);
  });

  it('leaves out the observer, which every report is a run of, and reads from a start time', () => {
    const runs = store();
    const at = (hour: number): number => NINE + hour * 60 * MINUTE;
    for (const hour of [0, 1, 2]) {
      const row = { last_schedule_time: iso(at(hour)), last_success_time: iso(at(hour) + MINUTE) };
      runs.ingest([job(row), job({ ...row, workload_key: 'platform-observer' })], at(hour) + 2 * MINUTE);
    }
    expect(runs.runs('platform-observer', 5)).toEqual([]);
    expect(runs.runs('nightly', 5, at(1)).map((run) => run.scheduled_at)).toEqual([at(2), at(1)]);
    expect(runs.runs('nightly', 1)).toHaveLength(1);
  });

  it('writes a run as the owner API names it, absent fields left out', () => {
    const base = { job: 'nightly', scheduled_at: NINE, reason: null, exit_code: null };
    expect(runView({ ...base, state: 'running', finished_at: null })).toEqual({
      name: `jobs/nightly/runs/${String(NINE / 1000)}`,
      schedule_time: iso(NINE),
      state: 'running',
    });
    expect(
      runView({ ...base, state: 'failed', finished_at: NINE + MINUTE, reason: 'oom_killed', exit_code: 137 }),
    ).toMatchObject({ state: 'failed', end_time: iso(NINE + MINUTE), failure: 'oom_killed', exit_code: 137 });
  });

  it('drops a job’s runs past the retention when a new one starts', () => {
    const runs = store();
    const later = NINE + (RUNS_KEPT_DAYS + 1) * 24 * 60 * MINUTE;
    runs.ingest([job({ last_schedule_time: iso(NINE), last_success_time: iso(NINE + MINUTE) })], NINE + MINUTE);
    runs.ingest([job({ active_count: 1, last_schedule_time: iso(later) })], later);
    expect(runs.runs('nightly', 5).map((run) => run.scheduled_at)).toEqual([later]);
  });
});

import { DatabaseSync } from 'node:sqlite';
import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { describe, expect, it } from 'vitest';
import { JobRunStore, RUNS_KEPT_DAYS, runView } from '../src/job-runs.ts';
import { GRID_DAYS, RUNS_READ_MAX } from '../src/limits.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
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

  it('reads every day of the grid of a job that starts every half hour', () => {
    const runs = store();
    const starts = GRID_DAYS * 48;
    for (let index = 0; index < starts; index += 1) {
      const at = NINE + index * 30 * MINUTE;
      runs.ingest([job({ last_schedule_time: iso(at), last_success_time: iso(at + 1000) })], at + MINUTE);
    }
    expect(runs.runs('nightly', RUNS_READ_MAX, NINE)).toHaveLength(starts);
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

describe('the runs of a job that leaves its own record', () => {
  type Recorded = NonNullable<NonNullable<WorkloadObservation['job']>['recent_runs']>[number];
  /** The run of the slot `days` before today's, newest first in a record. */
  const slot = (days: number, over: Recorded): Recorded => {
    const at = NINE - days * DAY;
    return { create_time: iso(at), start_time: iso(at + 1000), end_time: iso(at + 5 * MINUTE), ...over };
  };
  /** A look at `at`, an hourly start of the CronJob that ended well, and the record it left. */
  const look = (at: number, ...recent: Recorded[]): WorkloadObservation =>
    job({
      last_schedule_time: iso(at),
      last_success_time: iso(at + 2000),
      job: { name: 'jobs/nightly', recent_runs: recent },
    });
  const all = (runs: JobRunStore) => runs.runs('nightly', 50).map((run) => [run.scheduled_at, run.state, run.reason]);

  it('are what the record tells, however often the CronJob looked', () => {
    const runs = store();
    const yesterday = slot(1, { state: 'succeeded' });
    const { end_time: _, ...open } = slot(0, {
      state: 'running',
      error: { reason: 'upload_refused', retryable: true },
    });
    runs.ingest([look(NINE, open, yesterday)], NINE + MINUTE);
    runs.ingest([look(NINE + HOUR, open, yesterday)], NINE + HOUR + MINUTE);
    expect(all(runs)).toEqual([
      [NINE, 'running', 'upload_refused'],
      [NINE - DAY, 'succeeded', null],
    ]);
    const late = slot(0, { state: 'failed', error: { reason: 'upload_refused' }, end_time: iso(NINE + 12 * HOUR) });
    runs.ingest([look(NINE + 13 * HOUR, late, yesterday)], NINE + 13 * HOUR + MINUTE);
    expect(all(runs)).toEqual([
      [NINE, 'failed', 'upload_refused'],
      [NINE - DAY, 'succeeded', null],
    ]);
    // When the job gave up is not the end of a run: the page would call it twelve hours long.
    expect(runs.runs('nightly', 1)[0]?.finished_at).toBeNull();
  });

  it('leave out a time that nothing was tried for, and one before the job was there', () => {
    const runs = store();
    const owed = { create_time: iso(NINE), state: 'queued' } as const;
    const before = slot(2, { state: 'failed', error: { reason: 'job_first_seen' } });
    runs.ingest([look(NINE, owed, slot(1, { state: 'succeeded' }), before)], NINE + MINUTE);
    expect(all(runs)).toEqual([[NINE - DAY, 'succeeded', null]]);
  });

  it('leave the last run of the CronJob that did the work before the job was there, and take the looks since', () => {
    const runs = store();
    const plain = (at: number) => job({ last_schedule_time: iso(at), last_success_time: iso(at + 2000) });
    for (const at of [NINE - 30 * DAY, NINE, NINE + 5 * DAY]) runs.ingest([plain(at)], at + MINUTE);
    const before = slot(0, { state: 'failed', error: { reason: 'job_first_seen' } });
    runs.ingest([look(NINE + 5 * DAY + HOUR, before)], NINE + 5 * DAY + HOUR + MINUTE);
    expect(all(runs)).toEqual([
      [NINE, 'succeeded', null],
      [NINE - 30 * DAY, 'succeeded', null],
    ]);
  });

  it('touch no run of another job', () => {
    const runs = store();
    const plain = (key: string, at: number) =>
      job({ workload_key: key, last_schedule_time: iso(at), last_success_time: iso(at + 2000) });
    for (const at of [NINE, NINE + HOUR])
      runs.ingest([plain('nightly', at), plain('nightly-2', at), plain('weekly', at)], at + MINUTE);
    runs.ingest(
      [look(NINE + 2 * HOUR, slot(0, { state: 'succeeded' })), plain('nightly-2', NINE + 2 * HOUR)],
      NINE + 2 * HOUR + MINUTE,
    );
    expect(['nightly', 'nightly-2', 'weekly'].map((key) => runs.runs(key, 50).length)).toEqual([1, 3, 2]);
  });

  it('take the place of the looks kept since the record’s oldest run', () => {
    const runs = store();
    const plain = (at: number) => job({ last_schedule_time: iso(at), last_success_time: iso(at + 2000) });
    const old = NINE - 3 * DAY;
    for (const at of [old, NINE - DAY + HOUR, NINE - HOUR]) runs.ingest([plain(at)], at + MINUTE);
    const kept = [slot(0, { state: 'succeeded' }), slot(1, { state: 'succeeded' })];
    runs.ingest([look(NINE, ...kept)], NINE + 6 * MINUTE);
    expect(all(runs).map(([at]) => at)).toEqual([NINE, NINE - DAY, old]);
    // A report that could not read the record keeps the look until the next one that did.
    runs.ingest([plain(NINE + HOUR)], NINE + HOUR + MINUTE);
    runs.ingest([look(NINE + 2 * HOUR, ...kept)], NINE + 2 * HOUR + MINUTE);
    expect(all(runs).map(([at]) => at)).toEqual([NINE, NINE - DAY, old]);
  });

  it('end without an outcome once the record has forgotten them, and are kept as long as any other', () => {
    const runs = store();
    const { end_time: _, ...open } = slot(3, { state: 'running' });
    runs.ingest([look(NINE - 3 * DAY, open)], NINE - 3 * DAY + MINUTE);
    const old = slot(RUNS_KEPT_DAYS + 1, { state: 'succeeded' });
    runs.ingest([look(NINE, slot(0, { state: 'succeeded' }), slot(1, { state: 'succeeded' }))], NINE + 6 * MINUTE);
    expect(all(runs).at(-1)).toEqual([NINE - 3 * DAY, 'unseen', null]);
    runs.ingest([look(NINE + HOUR, slot(0, { state: 'succeeded' }), old)], NINE + HOUR);
    expect(all(runs)).toEqual([[NINE, 'succeeded', null]]);
  });
});

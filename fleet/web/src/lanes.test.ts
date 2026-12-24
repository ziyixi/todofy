import { describe, expect, it } from 'vitest';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import {
  busySpans,
  dayCells,
  lastDays,
  outcome,
  runMark,
  serverLanes,
  toRuns,
  troubles,
  type LaneSource,
} from './lanes.ts';
import { toGrid } from './metrics.ts';
import { DAY, HOUR, MINUTE, serverApps, toldSince, type Run } from './server.ts';
import { daySummary, INVENTORY, JOB_RUNS } from './test/nodes.ts';

const NOW = Date.parse('2026-10-03T00:06:00Z');
const REPORT = { ...fixture, workload_inventory: INVENTORY } as unknown as HostReport;
const nothing = (): void => undefined;
const source = (over: Partial<LaneSource> = {}): LaneSource => ({
  apps: serverApps(REPORT),
  runs: toRuns(JOB_RUNS),
  grid: null,
  changes: [],
  releases: [],
  from: NOW - DAY,
  to: NOW,
  openJob: nothing,
  openApp: nothing,
  openReleases: nothing,
  openHost: nothing,
  openServices: nothing,
  ...over,
});

describe('the lanes under the load', () => {
  it('reads runs and drops one it cannot place', () => {
    const runs = toRuns([...JOB_RUNS, { name: 'jobs/x/runs/1', state: 'failed' }, { name: 'odd', schedule_time: 'x' }]);
    expect(runs).toHaveLength(JOB_RUNS.length);
    expect(toRuns(undefined)).toEqual([]);
  });
  it('tells a run that is tried again from one under way: a warning until it ends', () => {
    const row = { name: 'jobs/x/runs/1', schedule_time: '2026-10-02T21:00:00Z', state: 'running' } as const;
    const [open, again] = toRuns([row, { ...row, failure: 'job_timeout' }]);
    if (open === undefined || again === undefined) throw new Error('no runs');
    expect([open.state, again.state]).toEqual(['running', 'retrying']);
    const mark = runMark(again, { title: 'x', colour: 1, now: NOW, pick: nothing });
    expect(mark).toMatchObject({ from: again.from, to: again.from, colour: 'warn', shape: 'diamond' });
    expect(mark.tip?.note).toBe('超过一次能用的时间');
    const [cell] = dayCells([again], [new Date(again.from).setHours(0, 0, 0, 0)]);
    expect(cell).toEqual({ state: 'warn', text: '1 次，1 次还没做成' });
  });
  it('tells a run that its job gave up on from one that failed', () => {
    const row = { name: 'jobs/x/runs/1', schedule_time: '2026-10-02T11:00:00Z', state: 'failed' } as const;
    const runs = toRuns([
      { ...row, failure: 'job_too_late' },
      { ...row, failure: 'error', end_time: '2026-10-02T11:03:00Z' },
    ]);
    expect(runs.map(outcome)).toEqual(['放弃了', '失败']);
    const tips = runs.map((run) => runMark(run, { title: 'x', colour: 1, now: NOW, pick: nothing }).tip?.rows);
    expect(tips.map((rows) => rows?.map((each) => each.name))).toEqual([
      ['开始', '结果'],
      ['开始', '用时', '结果'],
    ]);
  });
  it('gives each busy app a lane, the quiet ones one lane, and the backups of all apps one lane', () => {
    const lanes = serverLanes(source());
    expect(lanes.map((lane) => lane.name)).toEqual(['Newsletter 引擎', '其余 2 个', '备份']);
    const [app, , backups] = lanes;
    expect(app?.note).toBe('1/2 失败');
    // A failure is a diamond, whatever the app's colour.
    expect(app?.runs.filter((run) => run.shape === 'diamond')).toHaveLength(1);
    expect(backups?.runs).toHaveLength(1);
  });
  it('shows a release only from the second version on, and trouble from start to end', () => {
    const release = (at: string, sha: string) => ({ observation_time: at, workload: 'newsletter', source_sha: sha });
    const lanes = serverLanes(
      source({
        releases: [release('2026-10-02T12:00:00Z', 'b'), release('2026-10-02T10:00:00Z', 'a')],
        changes: [{ observation_time: '2026-10-02T20:00:00Z', code: 'disk_high' }],
      }),
    );
    expect(lanes.find((lane) => lane.name === '发布')?.runs).toHaveLength(1);
    expect(lanes.find((lane) => lane.name === '异常')?.runs[0]).toMatchObject({ to: NOW, colour: 'warn' });
  });
  it('joins busy steps into one stretch and ignores a quiet service', () => {
    const grid = toGrid(daySummary());
    if (grid === null) throw new Error('no grid');
    const spans = busySpans(grid, [0.1, 0.5, 0.9, null, 0.4, 0.1, 0.1, 0.1, 0.3]);
    expect(spans.map((each) => [(each.from - grid.start) / (5 * MINUTE), each.peak])).toEqual([
      [1, 0.9],
      [8, 0.3],
    ]);
  });
  it('pairs a trouble with its end, and one that began before the log with the start', () => {
    const from = NOW - 10 * HOUR;
    const found = troubles(
      [
        { observation_time: '2026-10-02T23:00:00Z', code: 'resolved_memory_high' },
        { observation_time: '2026-10-02T22:00:00Z', code: 'deployment_pending' },
        { observation_time: '2026-10-02T21:00:00Z', code: 'daemon_ssh_failed' },
      ],
      from,
      NOW,
    );
    expect(found.map((each) => [each.code, each.from === from, each.to === NOW])).toEqual([
      ['memory_high', true, false],
      ['daemon_ssh_failed', false, true],
    ]);
  });
});

describe('one cell per day', () => {
  const days = lastDays(NOW, 3);
  const at = (index: number, state: Run['state']): Run => {
    const from = (days[index] ?? 0) + HOUR;
    return { job: 'x', from, to: from + MINUTE, state, failure: null, exitCode: null };
  };
  it('tells "not recorded yet" from "did not run"', () => {
    expect(dayCells([at(1, 'succeeded')], days).map((cell) => cell.state)).toEqual(['unknown', 'ok', 'idle']);
    expect(dayCells([], days).map((cell) => cell.state)).toEqual(['unknown', 'unknown', 'unknown']);
  });
  it('knows the days without a run of a job that runs seldom, as far back as its own record goes', () => {
    const drill = { workload_key: 'x', state: 'ready', readiness_probe: false } as const;
    const recordOf = (day: number) =>
      toldSince({ ...drill, job: { name: 'jobs/x', recent_runs: [{ create_time: new Date(day).toISOString() }] } });
    const cells = (since: number) => dayCells([], days, since).map((cell) => cell.state);
    expect(cells(recordOf((days[0] ?? 0) - 5 * DAY))).toEqual(['idle', 'idle', 'idle']);
    expect(cells(recordOf((days[1] ?? 0) + HOUR))).toEqual(['unknown', 'idle', 'idle']);
    expect(cells(toldSince(drill))).toEqual(['unknown', 'unknown', 'unknown']);
  });
  it('marks a day with some failures apart from one where all failed', () => {
    const cells = dayCells([at(0, 'failed'), at(1, 'failed'), at(1, 'succeeded')], days);
    expect(cells.map((cell) => cell.state)).toEqual(['danger', 'warn', 'idle']);
    expect(cells[1]?.text).toBe('2 次，1 次失败');
  });
});

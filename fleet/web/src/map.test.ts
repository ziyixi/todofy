import { describe, expect, it, vi } from 'vitest';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { lastDay, serverMap, type MapSource } from './map.ts';
import { latestValues, toGrid } from './metrics.ts';
import { DAY, HOUR, serverApps, type Run } from './server.ts';
import { daySummary, INVENTORY, NODE } from './test/nodes.ts';

const NOW = Date.parse('2026-10-03T00:06:00Z');
const run = (job: string, state: Run['state'] = 'succeeded', from = NOW - HOUR): Run => ({
  job,
  from,
  to: from + 60_000,
  state,
  failure: null,
  exitCode: null,
});

function source(inventory: unknown = INVENTORY, more: Partial<MapSource> = {}): MapSource {
  const report = { ...fixture, workload_inventory: inventory } as unknown as HostReport;
  return {
    report,
    apps: serverApps(report),
    values: latestValues(NODE),
    grid: toGrid(daySummary()),
    runs: [run('newsletter-daily'), run('newsletter-daily', 'failed'), run('newsletter-backup')],
    releases: [],
    fresh: true,
    now: NOW,
    open: vi.fn(),
    ...more,
  };
}
const stopOf = (from: MapSource, id: string) => serverMap(from).stops.find((stop) => stop.id === id);
const routeOf = (from: MapSource, start: string, end: string) =>
  serverMap(from).routes.find((route) => route.from === start && route.to === end);

describe('the map inside the server', () => {
  it('runs from what starts work, through the server, to the apps and their backups', () => {
    const map = serverMap(source());
    const ids = new Set(map.stops.map((stop) => stop.id));
    expect(ids.size).toBe(map.stops.length);
    expect(map.routes.every((route) => ids.has(route.from) && ids.has(route.to))).toBe(true);
    expect(stopOf(source(), 'app-newsletter')).toMatchObject({ column: 2, state: 'ok', text: '内存 256 MB' });
    // Three apps fill the three rows; the backups stand beside their middle.
    expect(map.stops.filter((stop) => stop.column === 2).map((stop) => stop.row)).toEqual([0, 1, 2]);
    expect(stopOf(source(), 'backup')?.row).toBe(1);
  });
  it('counts the runs of the day, and lets nothing move where nothing counts', () => {
    expect(routeOf(source(), 'jobs', 'app-newsletter')?.text).toBe('3 次，1 次失败');
    expect(routeOf(source(), 'app-newsletter', 'backup')?.text).toBe('1 次');
    expect(routeOf(source(), 'tunnel', 'app-newsletter')).toMatchObject({ text: null, busy: 0 });
    expect(routeOf(source(), 'requests', 'tunnel')?.text).toContain('整台服务器收');
    // An app that is nothing but a tunnel gets no requests of its own.
    expect(routeOf(source(), 'tunnel', 'app--')).toBeUndefined();
    const old = source(INVENTORY, { runs: [run('newsletter-daily', 'succeeded', NOW - 2 * DAY)] });
    expect(routeOf(old, 'clock', 'jobs')?.text).toBe('0 次');
    expect(routeOf(source(INVENTORY, { runs: [] }), 'clock', 'jobs')).toMatchObject({ text: null, busy: 0 });
  });
  it('breaks an app whose service is not ready, and only warns of a failed job', () => {
    const change = (list: 'workloads' | 'jobs') => ({
      ...INVENTORY,
      [list]: INVENTORY[list].map((item, index) => (index === 0 ? { ...item, state: 'degraded' } : item)),
    });
    expect(stopOf(source(change('workloads')), 'app-newsletter')).toMatchObject({
      state: 'danger',
      word: '1 个服务没有就绪',
    });
    expect(stopOf(source(change('jobs')), 'app-newsletter')).toMatchObject({ state: 'warn' });
    const stale = source(change('workloads'), { fresh: false });
    expect(serverMap(stale).stops.every(({ state }) => state === undefined || state === 'unknown')).toBe(true);
  });
  it('counts a release only once a workload runs another version than its first', () => {
    const row = (at: number, sha: string) => ({
      observation_time: new Date(at).toISOString(),
      workload: 'newsletter',
      source_sha: sha.repeat(40),
    });
    const first = source(INVENTORY, { releases: [row(NOW - HOUR, 'a')] });
    expect(stopOf(first, 'code')?.text).toBe('0 次发布');
    const second = source(INVENTORY, { releases: [row(NOW - HOUR, 'b'), row(NOW - 2 * HOUR, 'a')] });
    expect(stopOf(second, 'code')?.text).toBe('1 次发布');
    expect(routeOf(second, 'release', 'app-newsletter')?.text).toBe('1 次');
  });
  it('opens what a stop stands for', () => {
    const at = source();
    stopOf(at, 'app-newsletter')?.pick?.();
    expect(at.open).toHaveBeenCalledWith({ kind: 'app', key: 'newsletter' });
  });
  it('adds up only the last 24 hours, and says nothing of a metric nobody recorded', () => {
    const grid = toGrid(daySummary());
    const whole = lastDay(grid, 'network_receive_bytes_per_second', NOW) ?? 0;
    const half = lastDay(grid, 'network_receive_bytes_per_second', NOW + DAY / 2) ?? 0;
    expect(half).toBeLessThan(whole * 0.7);
    expect(lastDay(grid, 'absent', NOW)).toBeNull();
    expect(lastDay(null, 'network_receive_bytes_per_second', NOW)).toBeNull();
  });
});

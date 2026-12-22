import { describe, expect, it } from 'vitest';
import {
  diskRoles,
  filesystemPercent,
  fullest,
  labelsOf,
  latestValues,
  memoryPercent,
  nodeFreshness,
  orderRoles,
  toGrid,
} from './metrics.ts';
import { daySummary, NODE } from './test/nodes.ts';

describe('node telemetry model', () => {
  it('places points on the step grid and leaves missing steps empty', () => {
    const grid = toGrid(daySummary(undefined, [10, 11, 200]));
    expect(grid?.count).toBe(288);
    const cpu = grid?.mean.get('cpu_percent') ?? [];
    expect(cpu).toHaveLength(288);
    expect(cpu[9]).not.toBeNull();
    expect(cpu[10]).toBeNull();
    expect(cpu[11]).toBeNull();
    expect(cpu[200]).toBeNull();
    expect(grid?.mean.get('workload_cpu_cores:newsletter')).toHaveLength(288);
  });
  it('ignores an unusable summary and points outside the range', () => {
    expect(toGrid({})).toBeNull();
    const summary = daySummary();
    const grid = toGrid({
      ...summary,
      series: [{ metric: 'cpu_percent', points: [{ time: '2020-01-01T00:00:00Z', mean: 5, max: 5 }] }],
    });
    expect(grid?.mean.get('cpu_percent')?.every((v) => v === null)).toBe(true);
  });
  it('derives filesystem percent only where both sides exist', () => {
    const summary = daySummary();
    const series = summary.series.map((s) =>
      s.metric === 'filesystem_available_bytes' && s.label === 'k3s' ? { ...s, points: s.points.slice(1) } : s,
    );
    const grid = toGrid({ ...summary, series });
    if (!grid) throw new Error('no grid');
    const k3s = filesystemPercent(grid, 'k3s');
    expect(k3s[0]).toBeNull();
    expect(k3s[1]).toBeCloseTo(9, 5);
  });
  it('reads latest values, labels and roles in a stable order', () => {
    const values = latestValues(NODE);
    expect(values.get('cpu_percent')).toBe(12.5);
    expect(values.get('filesystem_used_bytes:k3s')).toBe(45 * 1024 ** 3);
    expect(orderRoles(labelsOf(values.keys(), 'filesystem_used_bytes'))).toEqual(['root', 'k3s']);
    expect(orderRoles(['zfs', 'state', 'root'])).toEqual(['root', 'state', 'zfs']);
    expect(latestValues(undefined).size).toBe(0);
  });
  it('reads memory as a share, with a gap where the total is missing', () => {
    const summary = daySummary();
    const series = summary.series.map((s) =>
      s.metric === 'memory_total_bytes' ? { ...s, points: s.points.slice(1) } : s,
    );
    const grid = toGrid({ ...summary, series });
    if (!grid) throw new Error('no grid');
    expect(memoryPercent(grid)[0]).toBeNull();
    expect(memoryPercent(grid)[1]).toBeCloseTo(37.8, 1);
  });
  it("lists the observer's own volume only while it is the fullest", () => {
    const summary = daySummary();
    const own = (used: number, free: number) =>
      toGrid({
        ...summary,
        series: [
          ...summary.series,
          ...Object.entries({ filesystem_used_bytes: used, filesystem_available_bytes: free }).map(
            ([metric, value]) => ({
              metric,
              label: 'state',
              points: (summary.series[0]?.points ?? []).map(({ time }) => ({ time, mean: value, max: value })),
            }),
          ),
        ],
      });
    const [empty, full] = [own(1, 999), own(999, 1)];
    if (!empty || !full) throw new Error('no grid');
    expect(diskRoles(empty)).toEqual(['root', 'k3s']);
    expect(diskRoles(full)).toEqual(['root', 'k3s', 'state']);
  });
  it('picks the filesystem that is fullest, not the largest', () => {
    const values = new Map([
      ['filesystem_used_bytes:k3s', 100],
      ['filesystem_available_bytes:k3s', 900],
      ['filesystem_used_bytes:root', 40],
      ['filesystem_available_bytes:root', 60],
    ]);
    expect(fullest(values)).toEqual({ role: 'root', used: 40, free: 60 });
    expect(fullest(new Map())).toBeNull();
  });
  it('judges node freshness like the server', () => {
    const received = '2026-10-03T00:00:00Z';
    const at = (minutes: number): number => Date.parse(received) + minutes * 60_000;
    expect(nodeFreshness(received, at(10))).toBe('fresh');
    expect(nodeFreshness(received, at(15))).toBe('stale');
    expect(nodeFreshness(received, at(21))).toBe('missing');
    expect(nodeFreshness(undefined, at(0))).toBe('never_seen');
  });
});

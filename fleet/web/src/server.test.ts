import { describe, expect, it } from 'vitest';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { latestValues, toGrid } from './metrics.ts';
import {
  diskForecast,
  forecastWords,
  HOUR,
  memoryUse,
  peakOf,
  serverApps,
  serverSteps,
  sumOf,
  totalOf,
  type Run,
} from './server.ts';
import { daySummary, INVENTORY, NODE } from './test/nodes.ts';

const GB = 1024 ** 3;
const NOW = Date.parse('2026-10-03T00:06:00Z');
const REPORT = { ...fixture, workload_inventory: INVENTORY } as unknown as HostReport;
const run = (state: Run['state'], from = NOW - HOUR): Run => ({
  job: 'newsletter-backup',
  from,
  to: from + 60_000,
  state,
  failure: null,
  exitCode: null,
});
const stepOf = (report: HostReport, name: string, day: Run[] | null = null, fresh = true) =>
  serverSteps(report, { fresh, day, now: NOW }).find((step) => step.name === name);

describe('the apps of a report', () => {
  it('groups services and jobs by app and gives the ones without an app their own group', () => {
    const apps = serverApps(REPORT);
    expect(apps.map((app) => app.id)).toEqual(['newsletter', '-', 'platform']);
    expect(apps[0]?.jobs).toHaveLength(2);
    expect(new Set(apps.map((app) => app.colour)).size).toBe(3);
    expect(serverApps(undefined)).toEqual([]);
  });
});

describe('the strip', () => {
  it('says each part works only while the report is fresh', () => {
    expect(stepOf(REPORT, 'k3s')).toEqual({ name: 'k3s', text: '3 个服务都在跑', state: 'ok' });
    expect(stepOf(REPORT, 'k3s', null, false)?.state).toBe('unknown');
  });
  it('counts the day by its ended runs and lets a failed latest run win', () => {
    const day = [run('succeeded'), run('failed'), run('running'), run('unseen')];
    expect(stepOf(REPORT, '定时任务', day)).toMatchObject({ text: '24 小时 1/2 成功', state: 'ok' });
    const jobs = INVENTORY.jobs.map((job, index) => (index === 0 ? { ...job, state: 'degraded' } : job));
    const failing = { ...REPORT, workload_inventory: { ...INVENTORY, jobs } } as unknown as HostReport;
    expect(stepOf(failing, '定时任务', day)).toMatchObject({ text: '1 个上次失败', state: 'warn' });
  });
  it('flags a backup older than a day and never calls a missing list healthy', () => {
    expect(stepOf(REPORT, '数据备份')).toMatchObject({ state: 'ok' });
    const old = INVENTORY.jobs.map((job) => ({ ...job, last_success_time: '2026-10-01T00:00:00Z' }));
    const late = { ...REPORT, workload_inventory: { ...INVENTORY, jobs: old } } as unknown as HostReport;
    expect(stepOf(late, '数据备份')).toMatchObject({ text: '1 份超过一天', state: 'warn' });
    const none = { ...REPORT, workload_inventory: undefined } as unknown as HostReport;
    expect(stepOf(none, 'k3s')?.state).toBe('unknown');
    expect(stepOf(none, '数据备份')?.state).toBe('unknown');
  });
  it('names the daemon that is down', () => {
    const daemons = { k3s: { state: 'active' }, ssh: { state: 'failed' } };
    const down = { ...REPORT, daemons, configured_daemons: undefined } as unknown as HostReport;
    expect(stepOf(down, '主机')).toMatchObject({ text: 'SSH 登录出错停下', state: 'danger' });
  });
});

describe('what the charts add up', () => {
  const grid = toGrid(daySummary(undefined, [10]));
  if (grid === null) throw new Error('no grid');
  it('adds workloads step by step and keeps a step nobody recorded empty', () => {
    const both = sumOf(grid, 'workload_memory_bytes', ['newsletter', 'platform-runtime', 'absent']);
    expect(both[0]).toBeCloseTo(0.32 * GB, 0);
    expect(both[10]).toBeNull();
    expect(sumOf(grid, 'workload_memory_bytes', ['absent']).every((value) => value === null)).toBe(true);
  });
  it('turns a rate into bytes over the window, and an absent one into nothing', () => {
    expect(totalOf(grid, 'network_receive_bytes_per_second')).toBeGreaterThan(80 * GB);
    expect(totalOf(grid, 'absent')).toBeNull();
    expect(peakOf(grid, [1, null, 3, 2])).toEqual({ value: 3, at: grid.start + 2 * 300_000 });
  });
  it('gives what no workload accounts for to the system', () => {
    const use = memoryUse(latestValues(NODE), serverApps(REPORT));
    expect(use?.apps.map((row) => row.app.id)).toEqual(['newsletter']);
    expect(use?.rest).toBe(5.75 * GB);
    expect(memoryUse(new Map(), [])).toBeNull();
  });
});

describe('how long the disk lasts', () => {
  const daily = (perDay: number, days = 28): number[] => Array.from({ length: days }, (_, day) => 100 + day * perDay);
  it('draws a straight line through the last weeks', () => {
    expect(diskForecast(daily(2), 400)).toEqual({ perDay: 2, daysLeft: 200 });
    expect(forecastWords(daily(2), 400)).toBe('照现在的速度，还能用 6 个月');
    expect(forecastWords(daily(2), 60)).toBe('照现在的速度，还能用 30 天');
  });
  it('says so when it is not growing or too young to tell', () => {
    expect(forecastWords(daily(0), 400)).toBe('最近 28 天没有变多');
    expect(forecastWords(daily(2, 6), 400)).toBe('记录满 7 天后，会估算还能用多久');
    expect(forecastWords([null, ...daily(2, 6)], 400)).toBe('记录满 7 天后，会估算还能用多久');
  });
});

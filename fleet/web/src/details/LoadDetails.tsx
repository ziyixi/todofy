/** The windows behind the load: one metric over a longer time, and one moment by app. */
import { useMemo } from 'react';
import { bars, timeline, type Drawing } from '@ziyixi/ui-charts';
import { Chart } from '@ziyixi/ui-charts/react';
import { useGrid } from '../data.ts';
import { bytes, bytesOf, cores, percent, span, time } from '../format.ts';
import type { MetricKind } from '../links.ts';
import {
  filesystemPercent,
  labelsOf,
  lastValue,
  memoryPercent,
  orderRoles,
  roleName,
  type Grid,
} from '../metrics.ts';
import { partTitle } from '../names.ts';
import { DAY, diskForecast, forecastWords, moments, partsOf, peakOf, sumOf, type ServerApp } from '../server.ts';
import { Rows, type Row, type ServerData } from './shared.tsx';
import { TunnelDetail } from './SystemDetails.tsx';

const share = (value: number): string => `${String(Math.round(value))}%`;

function percentLine(label: string, grid: Grid, name: string, values: (number | null)[]): Drawing {
  return timeline({
    label,
    from: grid.start,
    to: grid.end,
    zoom: true,
    lines: { at: moments(grid), height: 180, max: 100, format: share, series: [{ name, values, area: true }] },
  });
}

/** Who used it over the overview's window: each app's mean, the largest first. */
function appBars(
  data: ServerData,
  { metric, text, label }: { metric: string; text: (value: number) => string; label: string },
): Drawing | null {
  const { grid, apps, open } = data;
  if (grid === null) return null;
  const parts = apps.flatMap((app) => {
    const known = sumOf(grid, metric, partsOf(app)).filter((value) => value !== null);
    if (known.length === 0) return [];
    const mean = known.reduce((sum, value) => sum + value, 0) / known.length;
    return [
      {
        name: app.name,
        value: mean,
        text: text(mean),
        sub: `最高 ${text(Math.max(...known))}`,
        colour: app.colour,
        pick: () => open({ kind: 'app', key: app.id }),
      },
    ];
  });
  return bars({ label, parts: parts.toSorted((a, b) => b.value - a.value), columns: 2, dots: true });
}

const KINDS = {
  cpu: { metrics: ['cpu_percent'], name: 'CPU', by: 'workload_cpu_cores', text: cores },
  memory: {
    metrics: ['memory_used_bytes', 'memory_total_bytes'],
    name: '内存',
    by: 'workload_memory_bytes',
    text: bytes,
  },
} as const;

function ShareDetail({ data, kind }: { data: ServerData; kind: 'cpu' | 'memory' }) {
  const { metrics, name, by, text } = KINDS[kind];
  const { data: grid, failed } = useGrid(data.node?.name, 'month', metrics);
  const values = useMemo(
    () => (grid === null ? [] : kind === 'cpu' ? [...(grid.mean.get('cpu_percent') ?? [])] : memoryPercent(grid)),
    [grid, kind],
  );
  const drawing = useMemo(
    () => (grid === null ? null : percentLine(`最近 30 天的${name}`, grid, name, values)),
    [grid, name, values],
  );
  const users = useMemo(() => appBars(data, { metric: by, text, label: `${name}用在哪` }), [data, by, text, name]);
  const peak = grid === null ? null : peakOf(grid, values);
  return (
    <>
      <p className="pc-detail-lead">
        {failed ? '读不到历史。' : '最近 30 天，每 3 小时一个平均值。'}
        {peak === null ? '' : `最高 ${percent(peak.value)}，在 ${time(new Date(peak.at).toISOString())}。`}
      </p>
      {drawing === null ? null : <Chart drawing={drawing} />}
      {users === null ? null : (
        <>
          <h3>{data.window}里谁用得多（平均）</h3>
          <Chart drawing={users} />
        </>
      )}
    </>
  );
}

function DiskDetail({ data }: { data: ServerData }) {
  const { data: grid, failed } = useGrid(data.node?.name, 'half_year', [
    'filesystem_used_bytes',
    'filesystem_available_bytes',
  ]);
  const roles = useMemo(
    () => (grid === null ? [] : orderRoles(labelsOf(grid.mean.keys(), 'filesystem_used_bytes'))),
    [grid],
  );
  const drawing = useMemo(
    () =>
      grid === null
        ? null
        : timeline({
            label: '最近 180 天的磁盘',
            from: grid.start,
            to: grid.end,
            zoom: true,
            lines: {
              at: moments(grid),
              height: 180,
              max: 100,
              format: share,
              series: roles.map((role) => ({ name: roleName(role), values: filesystemPercent(grid, role) })),
            },
          }),
    [grid, roles],
  );
  const rows = roles.map((role): Row => {
    const used = grid?.mean.get(`filesystem_used_bytes:${role}`) ?? [];
    const free = lastValue(grid?.mean.get(`filesystem_available_bytes:${role}`));
    const taken = lastValue(used) ?? 0;
    const forecast = diskForecast(used, free);
    const pace = forecast === null ? [] : [`每天 ${forecast.perDay < 0 ? '−' : '+'}${bytes(Math.abs(forecast.perDay))}`];
    return {
      key: role,
      name: roleName(role),
      values: [bytesOf(taken, taken + (free ?? 0)), ...pace, forecastWords(used, free)],
    };
  });
  return (
    <>
      <p className="pc-detail-lead">
        {failed ? '读不到历史。' : '最近 180 天，每天一个平均值；还没有记录的日子留空。'}
      </p>
      {drawing === null ? null : <Chart drawing={drawing} />}
      <h3>每个分区</h3>
      <Rows label="每个分区" rows={rows} />
    </>
  );
}

export function MetricDetail({ data, metric }: { data: ServerData; metric: MetricKind }) {
  if (metric === 'disk') return <DiskDetail data={data} />;
  if (metric === 'network') return <TunnelDetail data={data} />;
  return <ShareDetail key={metric} data={data} kind={metric} />;
}

/** Who was running at one step of the load, and how much each app used then. */
export function MomentDetail({ data, at }: { data: ServerData; at: number }) {
  const { grid, apps, runs, now, open } = data;
  const index = grid === null ? -1 : Math.round((at - grid.start) / (grid.stepSeconds * 1000));
  const inside = grid !== null && index >= 0 && index < grid.count;
  const of = (metric: string, text: (value: number) => string): Drawing | null => {
    if (!inside) return null;
    const parts = apps.flatMap((app: ServerApp) => {
      const value = sumOf(grid, metric, partsOf(app))[index] ?? null;
      const pick = (): void => open({ kind: 'app', key: app.id });
      return value === null ? [] : [{ name: app.name, value, text: text(value), colour: app.colour, pick }];
    });
    const label = metric === 'workload_cpu_cores' ? '处理器' : '内存';
    return bars({ label, parts: parts.toSorted((a, b) => b.value - a.value), dots: true });
  };
  const [cpu, memory] = [of('workload_cpu_cores', cores), of('workload_memory_bytes', bytes)];
  const step = (grid?.stepSeconds ?? 0) * 1000;
  const active = runs.filter((run) => run.from < at + step && (run.to ?? (run.state === 'running' ? now : run.from)) >= at);
  if (cpu === null || memory === null) return <p className="pc-detail-lead">这个时间不在{data.window}里。</p>;
  return (
    <>
      <p className="pc-detail-lead">
        {time(new Date(at).toISOString())} 起的 {span(step)}：CPU {percent(grid?.mean.get('cpu_percent')?.[index])}，内存{' '}
        {percent(grid === null ? null : memoryPercent(grid)[index])}。
      </p>
      <div className="pc-detail-columns">
        <div>
          <h3>处理器</h3>
          <Chart drawing={cpu} />
        </div>
        <div>
          <h3>内存</h3>
          <Chart drawing={memory} />
        </div>
      </div>
      <h3>这时在跑的任务</h3>
      {active.length === 0 ? (
        <p className="muted">没有定时任务在跑。</p>
      ) : (
        <Rows
          label="这时在跑的任务"
          rows={active.map((run) => {
            const app = apps.find((each) => partsOf(each).includes(run.job));
            return {
              key: `${run.job}-${String(run.from)}`,
              name: app === undefined ? run.job : `${app.name} · ${partTitle(run.job, app.id)}`,
              values: [`${time(new Date(run.from).toISOString())} 开始`],
              pick: () => open({ kind: 'job', key: run.job }),
            };
          })}
        />
      )}
      <p className="muted">
        {now - at > DAY ? '数字是这一小时的平均值。' : '数字是这 5 分钟的平均值。'}系统和 k3s 自己用的不在里面。
      </p>
    </>
  );
}

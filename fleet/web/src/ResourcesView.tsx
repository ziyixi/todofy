/** The longer history: every metric over a day to two years, and each app's share of the processor and the memory. */
import { useMemo, useState } from 'react';
import { timeline, type Drawing, type TimelineSeries } from '@ziyixi/ui-charts';
import { Board, Chart, Panel } from '@ziyixi/ui-charts/react';
import { Segmented, Select } from '@ziyixi/ui-kit';
import type { Node } from '@ziyixi/proto/fleet/ui/v1/node_wire';
import { RANGE_LABELS, useGrid, type RangeName } from './data.ts';
import { bytes, cores, load, rate, time } from './format.ts';
import {
  filesystemPercent,
  labelsOf,
  lastValue,
  memoryPercent,
  nodeKey,
  orderRoles,
  roleName,
  type Grid,
} from './metrics.ts';
import { moments, partsOf, sumOf, type ServerApp } from './server.ts';

const RANGES = (['day', 'week', 'month', 'half_year', 'two_years'] as const).map((value) => ({
  value,
  label: RANGE_LABELS[value],
}));
const STEP_NAMES: Readonly<Record<number, string>> = {
  300: '5 分钟',
  3_600: '1 小时',
  10_800: '3 小时',
  86_400: '1 天',
  259_200: '3 天',
};
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const share = (value: number): string => `${String(Math.round(value))}%`;

export function ResourcesView({
  nodes,
  apps,
  loading,
  failed = false,
}: {
  nodes: readonly Node[];
  apps: readonly ServerApp[];
  loading: boolean;
  failed?: boolean;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [range, setRange] = useState<RangeName>('week');
  const node = nodes.find((item) => item.name === chosen) ?? nodes[0];
  const { data: grid, failed: unread } = useGrid(node?.name, range);
  if (!node && failed) return <p role="alert">读不到服务器列表。登录过期时请刷新页面。</p>;
  if (!node) {
    return (
      <section className="pc-card empty-state">
        <h2>{loading ? '正在读取…' : '还没有收到用量'}</h2>
        {loading ? null : <p>服务器开始上报 CPU、内存、磁盘和网络以后，这里会显示它们的历史。</p>}
      </section>
    );
  }
  return (
    <>
      <div className="filters">
        {nodes.length > 1 ? (
          <Select<string>
            label="服务器"
            showLabel
            value={node.name ?? null}
            options={nodes.map((item) => ({ value: item.name ?? '', label: nodeKey(item.name) }))}
            onChange={setChosen}
          />
        ) : null}
        <p className="muted">
          {grid === null
            ? `最近一次读数在 ${time(node.sample_time)}`
            : `每个点是 ${STEP_NAMES[grid.stepSeconds] ?? `${String(grid.stepSeconds)} 秒`}的平均值，断开的地方没有记录`}
        </p>
        <Segmented label="看多久" options={RANGES} value={range} onChange={setRange} />
      </div>
      {unread ? <p role="alert">读不到历史。登录过期时请刷新页面。</p> : null}
      {grid === null && !unread ? <p role="status">正在读取历史…</p> : null}
      {grid === null ? null : <History grid={grid} node={node} apps={apps} />}
    </>
  );
}

interface HistoryPanel {
  readonly title: string;
  readonly note: string;
  readonly drawing: Drawing;
}

type LineOptions = Pick<Parameters<typeof drawLines>[1], 'format' | 'max'>;

function drawLines(
  grid: Grid,
  options: {
    label: string;
    series: readonly TimelineSeries[];
    format: (value: number) => string;
    max?: number;
  },
): Drawing {
  const { label, series, format, max } = options;
  const lines = { at: moments(grid), height: 180, format, series, ...(max === undefined ? {} : { max }) };
  return timeline({ label, from: grid.start, to: grid.end, zoom: true, lines });
}

const scaled = (values: readonly (number | null)[] | undefined, unit: number): (number | null)[] =>
  (values ?? []).map((value) => (value === null ? null : value / unit));

/** The node's own metrics. A longer step hides its peak, so the peak gets its own line then. */
function nodePanels(grid: Grid, cpuCount: number): HistoryPanel[] {
  const mean = (metric: string): (number | null)[] => [...(grid.mean.get(metric) ?? [])];
  const averaged = grid.stepSeconds > 300;
  const total = lastValue(grid.mean.get('memory_total_bytes'));
  const roles = orderRoles(labelsOf(grid.mean.keys(), 'filesystem_used_bytes'));
  const percentLines: LineOptions = { format: share, max: 100 };
  const cpu: TimelineSeries[] = [
    { name: '平均', values: mean('cpu_percent'), area: true },
    ...(averaged
      ? [{ name: '最高', values: [...(grid.max.get('cpu_percent') ?? [])], colour: 'neutral' as const }]
      : []),
    { name: '等磁盘', values: mean('cpu_iowait_percent') },
  ];
  return [
    {
      title: 'CPU',
      note: cpuCount > 0 ? `${String(cpuCount)} 核一共用了多少` : '一共用了多少',
      drawing: drawLines(grid, { label: 'CPU', series: cpu, ...percentLines }),
    },
    {
      title: '负载',
      note: cpuCount > 0 ? `一直高过 ${String(cpuCount)} 说明有事情在排队` : '同时想运行的事情',
      drawing: drawLines(grid, {
        label: '负载',
        format: load,
        series: [
          { name: '1 分钟', values: mean('load_1m') },
          { name: '15 分钟', values: mean('load_15m') },
        ],
      }),
    },
    {
      title: '内存',
      note: `一共 ${bytes(total)}`,
      drawing: drawLines(grid, {
        label: '内存',
        series: [{ name: '已用', values: memoryPercent(grid), area: true }],
        ...percentLines,
      }),
    },
    {
      title: '磁盘',
      note: '每个分区用掉的比例',
      drawing: drawLines(grid, {
        label: '磁盘',
        series: roles.map((role) => ({ name: roleName(role), values: filesystemPercent(grid, role) })),
        ...percentLines,
      }),
    },
    {
      title: '网络',
      note: '网卡每秒收发',
      drawing: drawLines(grid, {
        label: '网络',
        format: (value) => rate(value * MB),
        series: [
          { name: '收', values: scaled(grid.mean.get('network_receive_bytes_per_second'), MB), area: true },
          { name: '发', values: scaled(grid.mean.get('network_transmit_bytes_per_second'), MB) },
        ],
      }),
    },
  ];
}

/** One line per app, in the colour the overview gives it. */
function appPanels(grid: Grid, apps: readonly ServerApp[]): HistoryPanel[] {
  const lines = (metric: string, unit: number): TimelineSeries[] =>
    apps
      .map((app) => ({
        name: app.name,
        colour: app.colour,
        values: scaled(sumOf(grid, metric, partsOf(app)), unit),
      }))
      .filter((line) => line.values.some((value) => value !== null));
  const [cpu, memory] = [lines('workload_cpu_cores', 1), lines('workload_memory_bytes', GB)];
  if (cpu.length === 0 && memory.length === 0) return [];
  return [
    {
      title: '各应用的 CPU',
      note: '一个应用的服务和任务加在一起',
      drawing: drawLines(grid, { label: '各应用的 CPU', series: cpu, format: cores }),
    },
    {
      title: '各应用的内存',
      note: '一个应用的服务和任务加在一起',
      drawing: drawLines(grid, { label: '各应用的内存', series: memory, format: (value) => bytes(value * GB) }),
    },
  ];
}

function History({ grid, node, apps }: { grid: Grid; node: Node; apps: readonly ServerApp[] }) {
  const cpuCount = node.cpu_count ?? 0;
  const own = useMemo(() => nodePanels(grid, cpuCount), [grid, cpuCount]);
  const byApp = useMemo(() => appPanels(grid, apps), [grid, apps]);
  return (
    <Board>
      {[...byApp, ...own].map(({ title, note, drawing }) => (
        <Panel key={title} title={title} note={note} span={title === '网络' ? 12 : 6}>
          <Chart drawing={drawing} />
        </Panel>
      ))}
    </Board>
  );
}

/** The four small panels under the big chart: a number, a line of words, and the same window as a small line. */
import { useMemo } from 'react';
import { clock, monthDay, spark, type Drawing } from '@ziyixi/ui-charts';
import { Chart, Figure } from '@ziyixi/ui-charts/react';
import { useGrid } from './data.ts';
import type { ServerData } from './details/shared.tsx';
import { bytes, bytesOf, load, percent, rate } from './format.ts';
import type { MetricKind } from './links.ts';
import { filesystemPercent, fullest, lastValue, memoryPercent, type Grid } from './metrics.ts';
import { forecastWords, moments, totalOf } from './server.ts';

const share = (value: number): string => `${String(Math.round(value))}%`;
const known = (values: readonly (number | null)[]): number[] => values.filter((value) => value !== null);
const highest = (values: readonly (number | null)[], text: (value: number) => string): string[] => {
  const some = known(values);
  return some.length === 0 ? [] : [`最高 ${text(Math.max(...some))}`];
};

interface Line {
  readonly label: string;
  readonly grid: Grid | null;
  readonly values: readonly (number | null)[];
  readonly format: (value: number) => string;
  readonly metric: MetricKind;
}

function useSpark(data: ServerData, { label, grid, values, format, metric }: Line): Drawing | null {
  const { open } = data;
  return useMemo(() => {
    if (grid === null || known(values).length === 0) return null;
    const daily = grid.stepSeconds >= 86_400;
    const at = moments(grid).map((each) => (daily ? monthDay(each) : `${monthDay(each)} ${clock(each)}`));
    return spark({ label, at, values, format, pick: () => open({ kind: 'metric', metric }) });
  }, [label, grid, values, format, metric, open]);
}

const Small = ({ drawing }: { drawing: Drawing | null }) => (drawing === null ? null : <Chart drawing={drawing} />);
const NONE: readonly (number | null)[] = [];

function CpuFigure({ data }: { data: ServerData }) {
  const { values, grid, node, window } = data;
  const used = grid?.mean.get('cpu_percent') ?? NONE;
  const drawing = useSpark(data, { label: `${window}的 CPU`, grid, values: used, format: share, metric: 'cpu' });
  const now = values.get('cpu_percent');
  const sub = [
    ...(values.has('load_15m') ? [`15 分钟负载 ${load(values.get('load_15m'))}`] : []),
    ...highest(used, share),
  ];
  return (
    <Figure
      title="CPU"
      span={3}
      number={now === undefined ? '未知' : share(now)}
      unit={node?.cpu_count ? `/ ${String(node.cpu_count)} 核` : '还没有上报'}
      sub={sub.join(' · ')}
    >
      <Small drawing={drawing} />
    </Figure>
  );
}

function MemoryFigure({ data }: { data: ServerData }) {
  const { values, grid, report, window } = data;
  const used = useMemo(() => (grid === null ? NONE : memoryPercent(grid)), [grid]);
  const drawing = useSpark(data, { label: `${window}的内存`, grid, values: used, format: share, metric: 'memory' });
  const [now, total] = [values.get('memory_used_bytes'), values.get('memory_total_bytes')];
  if (now === undefined || !total) {
    return <Figure title="内存" span={3} number={percent(report.memory_used_percent)} sub="只有百分比" />;
  }
  const swap = values.get('swap_used_bytes');
  const sub = [...highest(used, share), ...(swap === undefined ? [] : [`交换 ${bytes(swap)}`])];
  return (
    <Figure title="内存" span={3} number={share((100 * now) / total)} unit={bytesOf(now, total)} sub={sub.join(' · ')}>
      <Small drawing={drawing} />
    </Figure>
  );
}

function NetworkFigure({ data }: { data: ServerData }) {
  const { values, grid, window } = data;
  const received = grid?.mean.get('network_receive_bytes_per_second') ?? NONE;
  const drawing = useSpark(data, {
    label: `${window}的网络，每秒收`,
    grid,
    values: received,
    format: rate,
    metric: 'network',
  });
  const [into, out] = ['receive', 'transmit'].map((side) =>
    grid === null ? null : totalOf(grid, `network_${side}_bytes_per_second`),
  );
  const [down, up] = [values.get('network_receive_bytes_per_second'), values.get('network_transmit_bytes_per_second')];
  return (
    <Figure
      title="网络"
      span={3}
      number={into == null ? '未知' : `收 ${bytes(into)}`}
      unit={out == null ? '还没有上报' : `发 ${bytes(out)}`}
      sub={down === undefined ? '要连着两次上报才有速率' : `现在每秒收 ${bytes(down)}，发 ${bytes(up)}`}
    >
      <Small drawing={drawing} />
    </Figure>
  );
}

const FILESYSTEMS = ['filesystem_used_bytes', 'filesystem_available_bytes'] as const;

function DiskFigure({ data }: { data: ServerData }) {
  const { values, node, report } = data;
  const { data: grid } = useGrid(node?.name, 'half_year', FILESYSTEMS);
  const disk = useMemo(() => fullest(values), [values]);
  const role = disk?.role ?? '';
  const line = useMemo(() => (grid === null ? NONE : filesystemPercent(grid, role)), [grid, role]);
  const drawing = useSpark(data, { label: '最近 180 天的磁盘', grid, values: line, format: percent, metric: 'disk' });
  if (disk === null) {
    // PR 953: an older report's one percentage is of whichever filesystem was fuller.
    return (
      <Figure
        title="磁盘"
        span={3}
        number={percent(report.disk_used_percent)}
        sub="系统与 k3s 数据中较满的一个，只有百分比"
      />
    );
  }
  const history = grid?.mean.get(`filesystem_used_bytes:${role}`) ?? NONE;
  const free = lastValue(grid?.mean.get(`filesystem_available_bytes:${role}`)) ?? disk.free;
  return (
    <Figure
      title="磁盘"
      span={3}
      number={share((100 * disk.used) / (disk.used + disk.free || 1))}
      unit={bytesOf(disk.used, disk.used + disk.free)}
      sub={forecastWords(history, free)}
    >
      <Small drawing={drawing} />
    </Figure>
  );
}

export function Figures({ data }: { data: ServerData }) {
  return (
    <>
      <CpuFigure data={data} />
      <MemoryFigure data={data} />
      <NetworkFigure data={data} />
      <DiskFigure data={data} />
    </>
  );
}

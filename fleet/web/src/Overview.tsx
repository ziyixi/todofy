/** The server's first screen: the load and who was running on one time axis, where the memory goes, four figures.
 * Under it, the map of what goes on inside. */
import { useMemo, useState } from 'react';
import { ring, timeline, type TimelineSeries } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Panel, Steps } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import type { FleetStatus } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_wire';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { Node } from '@ziyixi/proto/fleet/ui/v1/node_wire';
import { RANGE_LABELS, useGrid, useRuns } from './data.ts';
import { DetailWindow } from './details/DetailWindow.tsx';
import { OldNotice, type ServerData } from './details/shared.tsx';
import { Figures } from './Figures.tsx';
import { ago, bytes, duration, percent, time } from './format.ts';
import { serverLanes } from './lanes.ts';
import { useOpened, type Opened } from './links.ts';
import { filesystemPercent, fullest, latestValues, memoryPercent, nodeFreshness, type Grid } from './metrics.ts';
import { ServerMap } from './ServerMap.tsx';
import { DAY, HOUR, listGap, memoryUse, moments, serverApps, serverSteps, type Run } from './server.ts';

type WindowName = 'day' | 'week';
const LENGTHS: Readonly<Record<WindowName, number>> = { day: DAY, week: 7 * DAY };
const WINDOWS = (['day', 'week'] as const).map((value) => ({ value, label: RANGE_LABELS[value] }));

/** What each step of the strip opens, in the strip's order. */
const BEHIND: readonly Opened[] = [
  { kind: 'host' },
  { kind: 'services' },
  { kind: 'tunnel' },
  { kind: 'jobs' },
  { kind: 'backups' },
  { kind: 'releases' },
];

export interface OverviewProps {
  readonly view: FleetStatus;
  /** Undefined until the node list first answers. */
  readonly nodes: readonly Node[] | undefined;
  readonly nodesError: boolean;
  readonly now: number;
  /** When `view` was read. What the page asks for follows it, not the clock: while reads fail it keeps what it has. */
  readonly readAt: number;
}

export function Overview(props: OverviewProps) {
  const { report } = props.view;
  if (!report) {
    return (
      <section className="pc-card empty-state">
        <h2>服务器还没有上报过</h2>
        <p>服务器上的上报程序每 5 分钟发一次报告；收到第一份后，这里会显示负载、任务和内存。</p>
      </section>
    );
  }
  return <Server {...props} report={report} />;
}

function Server({ view, report, nodes, nodesError, now, readAt }: OverviewProps & { report: HostReport }) {
  const { opened, open, close } = useOpened();
  const [name, setName] = useState<WindowName>('day');
  // A moment picked in the longer window: its address opens it again, also after a reload.
  if (name === 'day' && opened?.kind === 'moment' && opened.at < now - LENGTHS.day) setName('week');
  const node = nodes?.find((each) => each.name === `nodes/${report.host_key}`) ?? nodes?.[0];
  const { data: grid, failed } = useGrid(node?.name, name);
  const { data: runs, failed: runsFailed } = useRuns('-', { since: readAt - LENGTHS[name] });
  const apps = useMemo(() => serverApps(report, runs ?? []), [report, runs]);
  const values = useMemo(() => latestValues(node), [node]);
  const data: ServerData = useMemo(
    () => ({
      view,
      report,
      apps,
      node,
      values,
      grid,
      runs: runs ?? [],
      window: `最近 ${RANGE_LABELS[name]}`,
      from: grid?.start ?? now - LENGTHS[name],
      now,
      open,
    }),
    [view, report, apps, node, values, grid, runs, name, now, open],
  );
  const fresh = view.freshness === 'fresh';
  const day = runs?.filter((run) => run.from >= now - DAY) ?? null;
  const steps = serverSteps(report, { fresh, day, now }).map((step, index) => ({
    ...step,
    pick: () => open(BEHIND[index] ?? { kind: 'host' }),
  }));
  const gap = listGap(report);
  const trouble = [
    ...(gap === null ? [] : [`这次上报里${gap}`]),
    ...(failed || nodesError ? ['负载曲线暂时读不到'] : []),
    ...(runsFailed ? ['任务的运行记录暂时读不到'] : []),
  ];
  return (
    <>
      <Facts items={factsOf({ view, node, values, now })} />
      {fresh ? null : (
        <OldNotice view={view} now={now}>
          可能是服务器、网络或上报程序出了问题。
        </OldNotice>
      )}
      <Steps label="服务器各部分" items={steps} />
      <Board>
        <Panel
          title={`最近 ${RANGE_LABELS[name]}`}
          note={[lanesNote(runs, data.from), ...trouble].join('。')}
          span={8}
          aside={<Segmented label="看多久" options={WINDOWS} value={name} onChange={setName} />}
        >
          <LoadChart data={data} />
        </Panel>
        <Panel title="内存用在哪" note="点一块看这个应用" span={4}>
          <MemoryRing data={data} />
        </Panel>
        <Figures data={data} />
        <ServerMap data={data} />
      </Board>
      {opened === null ? null : <DetailWindow data={data} opened={opened} close={close} />}
    </>
  );
}

/** What the lanes stand for, and since when runs are recorded while that is shorter than the window. */
export function lanesNote(runs: readonly Run[] | null, from: number): string {
  const base = '上面是负载，下面是谁在跑，同一条时间轴';
  if (runs === null) return base;
  if (runs.length === 0) return `${base}。还没有任务的运行记录`;
  const first = Math.min(...runs.map((run) => run.from));
  return first - from > 6 * HOUR ? `${base}。任务从 ${time(new Date(first).toISOString())} 起有记录` : base;
}

function factsOf({
  view,
  node,
  values,
  now,
}: {
  view: FleetStatus;
  node: Node | undefined;
  values: ReadonlyMap<string, number>;
  now: number;
}) {
  const total = values.get('memory_total_bytes');
  const boot = Date.parse(node?.boot_time ?? '');
  const running = nodeFreshness(node?.receive_time, now) === 'fresh' && Number.isFinite(boot);
  const size = [...(node?.cpu_count ? [`${String(node.cpu_count)} 核`] : []), ...(total ? [bytes(total)] : [])];
  return [
    ...(running ? [{ name: '已运行', value: duration((now - boot) / 1000) }] : []),
    ...(size.length === 0 ? [] : [{ name: '配置', value: size.join(' ') }]),
    { name: '最近上报', value: ago(view.receive_time, now) },
  ];
}

/** CPU, memory and the fullest filesystem as shares, so one scale carries all three. */
function shareLines(grid: Grid, disk: string | undefined): TimelineSeries[] {
  const lines = [
    { name: 'CPU', values: grid.mean.get('cpu_percent') ?? [], area: true },
    { name: '内存', values: memoryPercent(grid) },
    { name: '磁盘', values: disk === undefined ? [] : filesystemPercent(grid, disk), colour: 'neutral' as const },
  ];
  return lines.filter((line) => line.values.some((value) => value !== null));
}

function LoadChart({ data }: { data: ServerData }) {
  const { view, apps, runs, grid, values, from, now, open } = data;
  const drawing = useMemo(() => {
    const lanes = serverLanes({
      apps,
      runs,
      grid,
      changes: view.changes,
      releases: view.releases,
      from,
      to: now,
      openJob: (key) => open({ kind: 'job', key }),
      openApp: (key) => open({ kind: 'app', key }),
      openReleases: () => open({ kind: 'releases' }),
      openHost: () => open({ kind: 'host' }),
      openServices: () => open({ kind: 'services' }),
    });
    const at = grid === null ? [] : moments(grid);
    const series = grid === null ? [] : shareLines(grid, fullest(values)?.role);
    const pick = (index: number): void => {
      const moment = at[index];
      if (moment !== undefined) open({ kind: 'moment', at: moment });
    };
    const format = (value: number): string => `${String(Math.round(value))}%`;
    return timeline({
      label: '负载和任务',
      from,
      to: now,
      zoom: true,
      lanes,
      ...(series.length === 0 ? {} : { lines: { at, height: 176, max: 100, format, series, pick } }),
    });
  }, [view, apps, runs, grid, values, from, now, open]);
  return <Chart drawing={drawing} />;
}

function MemoryRing({ data }: { data: ServerData }) {
  const { values, apps, report, open } = data;
  const drawing = useMemo(() => {
    const use = memoryUse(values, apps);
    if (use === null) return null;
    const share = (value: number): string => percent((100 * value) / use.total);
    const parts = use.apps.map(({ app, bytes: held }) => ({
      name: app.name,
      value: held,
      text: bytes(held),
      rows: [{ name: '占全部内存', value: share(held) }],
      colour: app.colour,
      pick: () => open({ kind: 'app', key: app.id }),
    }));
    const rest = { name: '系统和 k3s', value: use.rest, text: bytes(use.rest), colour: 'neutral' as const };
    return ring({
      label: '内存用在哪',
      parts: [...parts, { ...rest, pick: () => open({ kind: 'metric', metric: 'memory' }) }],
      dots: true,
      columns: 2,
      centre: {
        value: `${String(Math.round((100 * use.used) / use.total))}%`,
        lines: [`已用 ${bytes(use.used)}`, `一共 ${bytes(use.total)}`],
      },
    });
  }, [values, apps, open]);
  if (drawing !== null) {
    return <Chart drawing={drawing} />;
  }
  return <p className="muted">还没有每个应用的内存读数。报告里的总用量是 {percent(report.memory_used_percent)}。</p>;
}

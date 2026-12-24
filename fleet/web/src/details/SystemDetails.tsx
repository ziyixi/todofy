/** The windows behind the strip: the host, the tunnels, the jobs, the backups and the releases. */
import { useMemo } from 'react';
import { count, matrix, monthDay, seriesColour, timeline } from '@ziyixi/ui-charts';
import { Chart, Legend } from '@ziyixi/ui-charts/react';
import { useGrid, useRuns } from '../data.ts';
import { dailyTotals, trafficColumns } from '../drawings.ts';
import { bytes, label, load, percent, rate, stateOf, time } from '../format.ts';
import { dayCells, isFirst, lastDays } from '../lanes.ts';
import { appTitle, changeWords, daemonName, daemonWords, isTunnel, jobKind, partTitle } from '../names.ts';
import { dayAfter, dayKey } from '../links.ts';
import { DAY, listGap, moments, serverApps, toldSince, totalOf, type ServerApp } from '../server.ts';
import { GRID_DAYS, OBSERVER_JOB } from '../../../worker/src/limits.ts';
import { RuntimeView } from './RuntimeView.tsx';
import { jobRow, Rows, serviceRow, type Row, type ServerData } from './shared.tsx';

const MB = 1024 ** 2;
const SIDES = ['收', '发'].map((name, index) => ({ name, colour: seriesColour(index) }));

export function HostDetail({ data }: { data: ServerData }) {
  const { report, node, grid, values, view, from, now } = data;
  const cpus = node?.cpu_count ?? 0;
  const drawing = useMemo(
    () =>
      grid === null
        ? null
        : timeline({
            label: '负载',
            from,
            to: now,
            lines: {
              at: moments(grid),
              height: 150,
              format: load,
              series: [
                { name: '1 分钟', values: grid.mean.get('load_1m') ?? [] },
                { name: '15 分钟', values: grid.mean.get('load_15m') ?? [] },
              ],
            },
          }),
    [grid, from, now],
  );
  const daemons: Row[] = Object.entries(report.configured_daemons ?? report.daemons).map(([name, daemon]) => ({
    key: name,
    name: daemonName(name),
    state: daemon.state === 'active' ? 'ok' : 'danger',
    values: [daemonWords(daemon.state)],
  }));
  const swap = values.get('swap_used_bytes');
  const wait = values.get('cpu_iowait_percent');
  return (
    <>
      <p className="pc-detail-lead">
        {cpus > 0 ? `${String(cpus)} 核：负载一直高过 ${String(cpus)}，说明有事情在排队。` : '还没有读到核数。'}
      </p>
      {drawing === null ? null : <Chart drawing={drawing} />}
      <div className="pc-detail-columns">
        <div>
          <h3>系统服务</h3>
          <Rows label="系统服务" rows={daemons} />
          <h3>现在</h3>
          <Rows
            label="现在"
            rows={[
              { key: 'boot', name: '开机于', values: [time(node?.boot_time)] },
              { key: 'swap', name: '交换内存', values: [swap === undefined ? '没有读数' : bytes(swap)] },
              { key: 'wait', name: '等磁盘', values: [wait === undefined ? '没有读数' : percent(wait)] },
              { key: 'observer', name: '上报程序', values: [(report.observer_source_sha ?? '未知').slice(0, 7)] },
            ]}
          />
        </div>
        <div>
          <h3>最近的变化</h3>
          {view.changes?.length ? (
            <Rows
              label="最近的变化"
              rows={view.changes.slice(0, 12).map((change, index) => ({
                key: String(index),
                name: changeWords(change.code ?? ''),
                values: [time(change.observation_time)],
              }))}
            />
          ) : (
            <p className="muted">还没有变化。</p>
          )}
        </div>
      </div>
      <h3>主机组件</h3>
      {report.host_components?.length ? (
        <Rows
          label="主机组件"
          rows={report.host_components.map((item) => ({
            key: item.component,
            name: daemonName(item.component),
            state: stateOf(item.state),
            values: [item.state === 'current' ? '是最新的' : label(item.state)],
          }))}
        />
      ) : (
        <p className="muted">这次上报没有主机组件的版本。</p>
      )}
    </>
  );
}

export function TunnelDetail({ data }: { data: ServerData }) {
  const { grid, from, now, report, apps, node } = data;
  const drawing = useMemo(
    () =>
      grid === null
        ? null
        : timeline({
            label: '网络速率',
            from,
            to: now,
            zoom: true,
            lines: {
              at: moments(grid),
              height: 160,
              format: (value) => rate(value * MB),
              series: (['receive', 'transmit'] as const).map((side) => ({
                name: side === 'receive' ? '收' : '发',
                area: side === 'receive',
                values: (grid.mean.get(`network_${side}_bytes_per_second`) ?? []).map((v) =>
                  v === null ? null : v / MB,
                ),
              })),
            },
          }),
    [grid, from, now],
  );
  const month = useGrid(node?.name, 'month', ['network_receive_bytes_per_second', 'network_transmit_bytes_per_second']);
  const traffic = useMemo(() => {
    if (month.data === null) return null;
    const at = moments(month.data);
    const totals = (metric: string) =>
      dailyTotals(at, month.data?.mean.get(metric) ?? at.map(() => null), month.data?.stepSeconds ?? 0);
    const received = totals('network_receive_bytes_per_second');
    return trafficColumns(received.days, received.totals, totals('network_transmit_bytes_per_second').totals);
  }, [month.data]);
  const outside = Object.entries(report.configured_daemons ?? report.daemons)
    .filter(([name]) => name.startsWith('cloudflared'))
    .map(([name, daemon]): Row => ({
      key: name,
      name: daemonName(name),
      state: daemon.state === 'active' ? 'ok' : 'danger',
      values: ['主机上', daemonWords(daemon.state)],
    }));
  const inside = apps.flatMap((app) =>
    app.services
      .filter((item) => isTunnel(item.workload_key))
      .map((item) => ({ ...serviceRow(item, app), name: `${app.name} · ${partTitle(item.workload_key, app.id)}` })),
  );
  const [received, sent] = [
    grid === null ? null : totalOf(grid, 'network_receive_bytes_per_second'),
    grid === null ? null : totalOf(grid, 'network_transmit_bytes_per_second'),
  ];
  return (
    <>
      <p className="pc-detail-lead">
        外面的请求都经隧道进来，服务器不开放端口。
        {received === null ? '' : `${data.window}一共收 ${bytes(received)}，发 ${bytes(sent)}。`}
      </p>
      {drawing === null ? null : <Chart drawing={drawing} />}
      {traffic === null ? null : (
        <>
          <h3>最近 30 天每天的流量</h3>
          <Legend items={SIDES} />
          <Chart drawing={traffic} />
        </>
      )}
      <h3>每条隧道</h3>
      <Rows label="每条隧道" rows={[...outside, ...inside]} />
    </>
  );
}

/** One row per scheduled job, one cell per day; a row opens the job in the same window, a cell the job's runs of that day. */
export function JobsDetail({ data, only }: { data: ServerData; only: 'all' | 'copies' }) {
  const { report, now, open } = data;
  const days = useMemo(() => lastDays(now, GRID_DAYS), [now]);
  const { data: runs, failed } = useRuns('-', { since: days[0] ?? now - GRID_DAYS * DAY });
  const rows = useMemo(() => jobsOf(serverApps(report, runs ?? []), only), [report, runs, only]);
  // The observer's runs are not recorded: a row of it would stay empty for good.
  const drawn = useMemo(() => rows.filter(({ item }) => item.workload_key !== OBSERVER_JOB), [rows]);
  const drawing = useMemo(
    () =>
      matrix({
        label: '每项任务最近 14 天',
        at: days.map(monthDay),
        rows: drawn.map(({ app, item }) => ({
          group: app.name,
          name: partTitle(item.workload_key, app.id),
          title: `${app.name} · ${partTitle(item.workload_key, app.id)}`,
          cells: dayCells(
            (runs ?? []).filter((run) => run.job === item.workload_key),
            days,
            toldSince(item),
          ),
          pickName: () => open({ kind: 'job', key: item.workload_key }),
        })),
        rowHeight: 24,
        pick: (row, column) => {
          const key = drawn[row]?.item.workload_key;
          const day = days[column];
          if (key === undefined || day === undefined) return;
          const ran = (runs ?? []).some((run) => run.job === key && run.from >= day && run.from < dayAfter(day));
          open({ kind: 'job', key, ...(ran ? { day: dayKey(day) } : {}) });
        },
      }),
    [days, drawn, runs, open],
  );
  const words = (): string => {
    if (failed) return '读不到运行记录。';
    if (runs === null) return '正在读取运行记录…';
    return runs.length > 0 ? '短横线是还没开始记录的日子，点一格看那天，点一行看它每次用了多久。' : '还没有运行记录。';
  };
  const gap = listGap(report);
  return (
    <>
      <p className="pc-detail-lead">
        {only === 'copies' ? '每天留一份备份，恢复演练证明它能用。' : '每行一项任务，每格一天。'}
        {words()}
        {gap === null ? '' : `这次上报里${gap}：没读到的任务只有从前的记录。`}
      </p>
      {runs === null && !failed ? null : <Chart drawing={drawing} />}
      <h3>上次跑得怎么样</h3>
      <Rows
        label="上次跑得怎么样"
        rows={rows.map(({ app, item }) => {
          const row = jobRow(item, app, now, () => open({ kind: 'job', key: item.workload_key }));
          return { ...row, name: `${app.name} · ${partTitle(item.workload_key, app.id)}` };
        })}
      />
    </>
  );
}

function jobsOf(apps: readonly ServerApp[], only: 'all' | 'copies') {
  return apps.flatMap((app) =>
    app.jobs
      .filter((item) => (only === 'all' ? item.suspended !== true : jobKind(item.workload_key) !== 'work'))
      .map((item) => ({ app, item })),
  );
}

const RELEASE_DAYS = 30;

export function ReleasesDetail({ data }: { data: ServerData }) {
  const { view, report, now } = data;
  const drawing = useMemo(() => {
    const releases = view.releases ?? [];
    const from = now - RELEASE_DAYS * DAY;
    const names = [...new Set(releases.map((row) => row.workload ?? ''))].sort();
    return timeline({
      label: '最近 30 天的发布',
      from,
      to: now,
      lanes: names.map((name) => {
        const own = releases.filter((row) => row.workload === name && !isFirst(releases, row));
        return {
          name: appTitle(name),
          note: `${count(own.length)} 次`,
          runs: own.map((row) => {
            const at = Date.parse(row.observation_time ?? '');
            const tip = {
              title: time(row.observation_time),
              rows: [{ name: '提交', value: (row.source_sha ?? '').slice(0, 7) }],
            };
            return { from: at, to: at, tip };
          }),
        };
      }),
    });
  }, [view.releases, now]);
  return (
    <>
      {view.releases?.length ? (
        <>
          <p className="pc-detail-lead">每个点是看到新版本在跑的时间，最多晚一次上报（5 分钟）。</p>
          <Chart drawing={drawing} />
        </>
      ) : (
        <p className="pc-detail-lead">还没有发布记录。</p>
      )}
      <h3>现在跑的和代码要的</h3>
      <RuntimeView runtime={report.runtime} />
    </>
  );
}

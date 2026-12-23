import { useMemo } from 'react';
import { bars, timeline, type TimelineLane } from '@ziyixi/ui-charts';
import { Chart } from '@ziyixi/ui-charts/react';
import { bytes, cores } from '../format.ts';
import { runMark } from '../lanes.ts';
import { partTitle } from '../names.ts';
import { listGap, moments, partsOf, sumOf, type ServerApp } from '../server.ts';
import { NewsletterView } from './NewsletterView.tsx';
import { jobRow, Rows, serviceRow, type ServerData } from './shared.tsx';

const GB = 1024 ** 3;

/** One app over the overview's window: its load, who ran when, its memory, then its parts. */
export function AppDetail({ data, id }: { data: ServerData; id: string }) {
  const app = data.apps.find((each) => each.id === id);
  if (app === undefined) return <p className="pc-detail-lead">最近的报告里没有这个应用。</p>;
  return (
    <>
      <AppCharts data={data} app={app} />
      {app.services.length > 0 && (
        <>
          <h3>常驻服务</h3>
          <Rows label="常驻服务" rows={app.services.map((item) => serviceRow(item, app))} />
        </>
      )}
      {app.jobs.length > 0 && (
        <>
          <h3>定时任务</h3>
          <Rows
            label="定时任务"
            rows={app.jobs.map((item) =>
              jobRow(item, app, data.now, () => data.open({ kind: 'job', key: item.workload_key })),
            )}
          />
        </>
      )}
      {id === 'newsletter' && <NewsletterView newsletter={data.report.newsletter} now={data.now} />}
    </>
  );
}

function AppCharts({ data, app }: { data: ServerData; app: ServerApp }) {
  const { grid, runs, from, now, open } = data;
  const load = useMemo(() => {
    const lanes: TimelineLane[] = app.jobs
      .map((item) => item.workload_key)
      .filter((key) => runs.some((run) => run.job === key))
      .map((key) => ({
        name: partTitle(key, app.id),
        pick: () => open({ kind: 'job', key }),
        runs: runs
          .filter((run) => run.job === key)
          .map((run) =>
            runMark(run, {
              title: partTitle(key, app.id),
              colour: app.colour,
              now,
              pick: () => open({ kind: 'job', key }),
            }),
          ),
      }));
    return timeline({
      label: `${app.name}的处理器`,
      from,
      to: now,
      zoom: true,
      ...(grid === null
        ? {}
        : {
            lines: {
              at: moments(grid),
              height: 130,
              format: cores,
              series: [
                {
                  name: '处理器',
                  values: sumOf(grid, 'workload_cpu_cores', partsOf(app)),
                  colour: app.colour,
                  area: true,
                },
              ],
            },
          }),
      lanes,
    });
  }, [app, grid, runs, from, now, open]);
  const memory = useMemo(
    () =>
      grid === null
        ? null
        : timeline({
            label: `${app.name}的内存`,
            from,
            to: now,
            lines: {
              at: moments(grid),
              height: 110,
              format: (value) => bytes(value * GB),
              series: [
                {
                  name: '内存',
                  values: sumOf(grid, 'workload_memory_bytes', partsOf(app)).map((v) => (v === null ? null : v / GB)),
                  colour: app.colour,
                  area: true,
                },
              ],
            },
          }),
    [app, grid, from, now],
  );
  return (
    <>
      <h3>{data.window}的处理器和任务</h3>
      <Chart drawing={load} />
      {memory !== null && (
        <>
          <h3>{data.window}的内存</h3>
          <Chart drawing={memory} />
        </>
      )}
    </>
  );
}

const CLUSTER = {
  ready: '集群正常。',
  degraded: '集群没有就绪。',
  unavailable: '集群连不上。',
  unknown: '集群状态不明。',
} as const;

/** Every service, by the memory it holds now. */
export function ServicesDetail({ data }: { data: ServerData }) {
  const { apps, values, open } = data;
  const drawing = useMemo(() => {
    const parts = apps.flatMap((app) =>
      app.services.map((item) => {
        const held = values.get(`workload_memory_bytes:${item.workload_key}`);
        const cpu = values.get(`workload_cpu_cores:${item.workload_key}`);
        return {
          name: app.services.length === 1 ? app.name : `${app.name} · ${partTitle(item.workload_key, app.id)}`,
          value: held ?? 0,
          text: held === undefined ? '没有内存读数' : bytes(held),
          sub: cpu === undefined ? '' : cores(cpu),
          colour: app.colour,
          pick: () => open({ kind: 'app', key: app.id }),
        };
      }),
    );
    return bars({
      label: '每个服务占多少内存',
      parts: parts.toSorted((a, b) => b.value - a.value),
      columns: 2,
      dots: true,
    });
  }, [apps, values, open]);
  const services = apps.flatMap((app) =>
    app.services.map((item) => {
      const row = serviceRow(item, app, () => open({ kind: 'app', key: app.id }));
      return { ...row, name: `${app.name} · ${partTitle(item.workload_key, app.id)}` };
    }),
  );
  const { cluster } = data.report;
  const gap = listGap(data.report);
  return (
    <>
      <p className="pc-detail-lead">
        条是内存，旁边是正在用的处理器。{CLUSTER[cluster.state]}
        {gap === null ? '' : `这次上报里${gap}${services.length > 0 ? '，可能还有别的服务' : ''}。`}
      </p>
      {services.length > 0 && (
        <>
          <Chart drawing={drawing} />
          <h3>有没有就绪</h3>
          <Rows label="服务的就绪情况" rows={services} />
        </>
      )}
    </>
  );
}

/**
 * What goes on inside the server, as one map: what starts work, what it comes through, the apps, their backups. A line
 * is as wide, and its dots as close, as the last 24 hours' count; nothing counts the requests one app gets, so those
 * lines stand still. A part that does not work turns red with its lines (`systemMap`).
 */
import type { MapOptions, MapRoute, MapStop, State } from '@ziyixi/ui-charts';
import type { Release } from '@ziyixi/proto/fleet/ui/v1/history_wire';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { bytes, cores } from './format.ts';
import { isFirst } from './lanes.ts';
import type { Opened } from './links.ts';
import type { Grid } from './metrics.ts';
import { isTunnel, jobKind } from './names.ts';
import { DAY, partsOf, serverSteps, stepAt, UNREADY, type Run, type ServerApp } from './server.ts';

export interface MapSource {
  readonly report: HostReport;
  readonly apps: readonly ServerApp[];
  readonly values: ReadonlyMap<string, number>;
  readonly grid: Grid | null;
  readonly runs: readonly Run[];
  readonly releases: readonly Release[] | undefined;
  readonly fresh: boolean;
  readonly now: number;
  readonly open: (next: Opened) => void;
}

const MB = 1024 ** 2;

/** By the logarithm of a day's amount, as on 总览's map: one line carries a handful, another a million. */
const line = (amount: number | null): Pick<MapRoute, 'width' | 'busy'> => {
  const size = Math.log10((amount ?? 0) + 1);
  return { width: 2 + size * 2.6, busy: Math.min(1, size / 3.5) };
};

/** Bytes of a rate over the steps that reach into the 24 hours before `now`; null when none of them was recorded. */
export function lastDay(grid: Grid | null, metric: string, now: number): number | null {
  if (grid === null) return null;
  const known = (grid.mean.get(metric) ?? []).filter(
    (value, index): value is number => value !== null && stepAt(grid, index + 1) > now - DAY,
  );
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) * grid.stepSeconds;
}

/** How an app stands: a service that is not ready breaks it, a job whose last run failed does not. */
function standing(app: ServerApp): { state: State; word: string } {
  const waiting = app.services.filter((item) => UNREADY.has(item.state)).length;
  if (waiting > 0) return { state: 'danger', word: `${String(waiting)} 个服务没有就绪` };
  const failed = app.jobs.filter((item) => item.state === 'degraded' && item.suspended !== true).length;
  if (failed > 0) return { state: 'warn', word: `${String(failed)} 个任务上次失败` };
  const unseen = [...app.services, ...app.jobs].some((item) => item.state === 'unknown');
  return unseen ? { state: 'unknown', word: '状态不明' } : { state: 'ok', word: '正常' };
}

function appStop({ values, fresh, open }: MapSource, app: ServerApp, row: number): MapStop {
  const sum = (metric: string): number | null => {
    const known = partsOf(app).flatMap((key) => values.get(`${metric}:${key}`) ?? []);
    return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
  };
  const [memory, cpu] = [sum('workload_memory_bytes'), sum('workload_cpu_cores')];
  const { state, word } = fresh ? standing(app) : { state: 'unknown' as const, word: '不知道现在怎样' };
  return {
    id: `app-${app.id}`,
    name: app.name,
    text: memory === null ? '' : `内存 ${bytes(memory)}`,
    column: 2,
    row,
    state,
    word,
    rows: [
      ...(cpu === null ? [] : [{ name: '处理器', value: cores(cpu) }]),
      ...(app.services.length === 0 ? [] : [{ name: '服务', value: `${String(app.services.length)} 个` }]),
      ...(app.jobs.length === 0 ? [] : [{ name: '定时任务', value: `${String(app.jobs.length)} 个` }]),
    ],
    pick: () => open({ kind: 'app', key: app.id }),
  };
}

/** The day's runs, counted; null while no run is recorded at all, which is not the same as none. */
function counter(runs: readonly Run[], now: number): (keys?: readonly string[]) => Pick<MapRoute, 'text'> & Counted {
  const day = runs.filter((run) => run.from >= now - DAY);
  return (keys) => {
    if (runs.length === 0) return { text: null, amount: null };
    const own = keys === undefined ? day : day.filter((run) => keys.includes(run.job));
    const failed = own.filter((run) => run.state === 'failed').length;
    const times = `${String(own.length)} 次`;
    return { text: failed === 0 ? times : `${times}，${String(failed)} 次失败`, amount: own.length };
  };
}
interface Counted {
  readonly amount: number | null;
}

/** The releases of the last 24 hours that a workload's running image showed; a workload's first row is not one. */
function releasesOf(source: MapSource, app?: ServerApp): number {
  const rows = source.releases ?? [];
  return rows.filter(
    (row) =>
      Date.parse(row.observation_time ?? '') >= source.now - DAY &&
      !isFirst(rows, row) &&
      (app === undefined || isOf(app, row.workload)),
  ).length;
}
const isOf = (app: ServerApp, workload: string | undefined): boolean =>
  workload !== undefined && (app.id === workload || partsOf(app).includes(workload));

/** The first two columns: what starts work, and the part of the server it comes through. */
function entrance(source: MapSource, rows: readonly [number, number, number]): MapOptions {
  const { report, runs, grid, fresh, now, open } = source;
  const day = runs.filter((run) => run.from >= now - DAY);
  const steps = new Map(serverSteps(report, { fresh, day, now }).map((step) => [step.name, step]));
  const [received, sent] = ['receive', 'transmit'].map((side) =>
    lastDay(grid, `network_${side}_bytes_per_second`, now),
  );
  const all = counter(runs, now)();
  const released = releasesOf(source);
  const through = (id: string, step: string, row: number, opened: Opened): MapStop => ({
    id,
    name: step,
    text: steps.get(step)?.text ?? '',
    column: 1,
    row,
    state: steps.get(step)?.state ?? 'unknown',
    pick: () => open(opened),
  });
  const network = received == null ? null : `整台服务器收 ${bytes(received)}，发 ${bytes(sent)}`;
  return {
    label: '服务器里面：什么在叫它做事，经过哪里，谁在做，备份到哪',
    stops: [
      {
        id: 'requests',
        name: '外面的请求',
        text: received == null ? '没有读数' : `收 ${bytes(received)}`,
        column: 0,
        row: rows[0],
        rows: sent == null ? [] : [{ name: '发出去', value: bytes(sent) }],
        pick: () => open({ kind: 'metric', metric: 'network' }),
      },
      {
        id: 'clock',
        name: '到点了',
        text: all.text ?? '没有记录',
        column: 0,
        row: rows[1],
        pick: () => open({ kind: 'jobs' }),
      },
      {
        id: 'code',
        name: '新版本',
        text: `${String(released)} 次发布`,
        column: 0,
        row: rows[2],
        pick: () => open({ kind: 'releases' }),
      },
      through('tunnel', '隧道', rows[0], { kind: 'tunnel' }),
      through('jobs', '定时任务', rows[1], { kind: 'jobs' }),
      through('release', '发布', rows[2], { kind: 'releases' }),
    ],
    routes: [
      { from: 'requests', to: 'tunnel', text: network, ...line(received == null ? null : received / MB) },
      { from: 'clock', to: 'jobs', text: all.text, ...line(all.amount) },
      { from: 'code', to: 'release', text: `${String(released)} 次`, ...line(released) },
    ],
  };
}

function appRoutes(source: MapSource, app: ServerApp): MapRoute[] {
  const to = `app-${app.id}`;
  const keys = app.jobs.map((item) => item.workload_key);
  const copies = keys.filter((key) => jobKind(key) === 'backup');
  const count = counter(source.runs, source.now);
  const [runs, copied] = [count(keys), count(copies)];
  const reported = source.report.runtime?.workloads.some((item) => isOf(app, item.workload_key)) === true;
  const released = releasesOf(source, app);
  return [
    ...(app.services.some((item) => !isTunnel(item.workload_key))
      ? [{ from: 'tunnel', to, text: null, ...line(null) }]
      : []),
    ...(keys.length > 0 ? [{ from: 'jobs', to, text: runs.text, ...line(runs.amount) }] : []),
    ...(reported || released > 0 ? [{ from: 'release', to, text: `${String(released)} 次`, ...line(released) }] : []),
    ...(copies.length > 0 ? [{ from: to, to: 'backup', text: copied.text, ...line(copied.amount) }] : []),
  ];
}

export function serverMap(source: MapSource): MapOptions {
  const { report, apps, fresh, now, open } = source;
  // Three rows at least, for what starts work; fewer apps stand in the middle of them.
  const last = Math.max(apps.length - 1, 2);
  const middle = last / 2;
  const { label, stops, routes } = entrance(source, [0, middle, last]);
  const backup = serverSteps(report, { fresh, day: null, now }).find((step) => step.name === '数据备份');
  return {
    label,
    stops: [
      ...stops,
      ...apps.map((app, index) => appStop(source, app, (last - apps.length + 1) / 2 + index)),
      {
        id: 'backup',
        name: '数据备份',
        text: backup?.text ?? '',
        column: 3,
        row: middle,
        state: backup?.state ?? 'unknown',
        pick: () => open({ kind: 'backups' }),
      },
    ],
    routes: [...routes, ...apps.flatMap((app) => appRoutes(source, app))],
  };
}

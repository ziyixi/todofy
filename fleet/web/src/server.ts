/**
 * The report, the metrics and the job runs, shaped into what the server page's charts draw. Pure: no DOM, no clock.
 * A value nobody recorded stays null, and what a report left out is "unknown", never "fine".
 */
import { seriesColour, type Colour, type State, type Step } from '@ziyixi/ui-charts';
import type { HostReport, WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { labelsOf, type Grid } from './metrics.ts';
import { appOfAlias, appTitle, daemonName, daemonWords, isTunnel, jobKind, UNLABELLED } from './names.ts';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** One app on the server: its services and its scheduled jobs. */
export interface ServerApp {
  readonly id: string;
  readonly name: string;
  readonly colour: Colour;
  readonly services: readonly WorkloadObservation[];
  readonly jobs: readonly WorkloadObservation[];
}

/** What is missing of the report's list of services and jobs; null when it was read whole. */
export function listGap(report: HostReport): string | null {
  const state = report.workload_inventory?.state;
  if (state === 'observed') return null;
  return state === 'truncated' ? '清单没有读全' : '没有读到清单';
}

/** The job's last run and its last success; ISO times, absent when there was none. */
export interface LastRun {
  readonly run: string | undefined;
  readonly success: string | undefined;
  /** Why the last one is not done, from its own record; the exit of a start says only that the job is late. */
  readonly failure?: string | undefined;
}

/**
 * From the record of a job that leaves one: it starts far more often than it works, and a start with nothing to do
 * succeeds too, so the cluster's own times say nothing about its work.
 */
export function lastRun({ job, last_schedule_time: run, last_success_time: success }: WorkloadObservation): LastRun {
  if (job === undefined) return { run, success };
  const done = job.recent_runs?.find(({ state }) => state === 'succeeded');
  return {
    run: job.recent_runs?.find(({ start_time: started }) => started !== undefined)?.create_time,
    success: done?.end_time ?? done?.create_time,
    failure: job.recent_runs?.find(({ state }) => state !== 'queued')?.error?.reason,
  };
}

/** The oldest time that a job's own record tells of; Infinity without a record. */
export const toldSince = ({ job }: WorkloadObservation): number =>
  Math.min(...(job?.recent_runs ?? []).map((run) => Date.parse(run.create_time ?? '')).filter(Number.isFinite));

/** The jobs with recorded runs that an unread list leaves out: when they ran is known, how they stand now is not. */
function leftOut(report: HostReport, runs: readonly Run[]): WorkloadObservation[] {
  if (listGap(report) === null) return [];
  const listed = new Set((report.workload_inventory?.jobs ?? []).map((item) => item.workload_key));
  const iso = (at: number): string => new Date(at).toISOString();
  return [...new Set(runs.map((run) => run.job))]
    .filter((key) => !listed.has(key))
    .sort()
    .map((key) => {
      const own = runs.filter((run) => run.job === key).toSorted((a, b) => b.from - a.from);
      const good = own.find((run) => run.state === 'succeeded')?.to ?? null;
      return {
        workload_key: key,
        app: appOfAlias(key),
        state: 'unknown',
        readiness_probe: false,
        last_schedule_time: iso(own[0]?.from ?? 0),
        ...(good === null ? {} : { last_success_time: iso(good) }),
      };
    });
}

/**
 * Apps with the most parts first, so an app keeps its colour whatever it uses at the moment. With `runs`, a job whose
 * line this report did not read stays with its app.
 */
export function serverApps(report: HostReport | null | undefined, runs: readonly Run[] = []): ServerApp[] {
  if (!report) return [];
  const { workloads = [], jobs: listed = [] } = report.workload_inventory ?? {};
  const jobs = [...listed, ...leftOut(report, runs)];
  const appOf = (item: WorkloadObservation): string => item.app ?? UNLABELLED;
  const ids = [...new Set([...workloads, ...jobs].map(appOf))];
  return ids
    .map((id) => ({
      id,
      name: appTitle(id),
      services: workloads.filter((item) => appOf(item) === id),
      jobs: jobs.filter((item) => appOf(item) === id),
    }))
    .sort((a, b) => {
      const size = b.services.length + b.jobs.length - a.services.length - a.jobs.length;
      return size || a.id.localeCompare(b.id);
    })
    .map((app, index) => ({ ...app, colour: seriesColour(index) }));
}

export const partsOf = (app: ServerApp): string[] => [...app.services, ...app.jobs].map((item) => item.workload_key);

/** The sum of one metric over some workloads, step by step; null where none of them has a value. */
export function sumOf(grid: Grid, metric: string, keys: readonly string[]): (number | null)[] {
  const rows = keys.map((key) => grid.mean.get(`${metric}:${key}`)).filter((row) => row !== undefined);
  return Array.from({ length: grid.count }, (_, index) => {
    const known = rows.map((row) => row[index]).filter((value) => value != null);
    return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
  });
}

/** The node's memory at one step, by app, with what no workload accounts for. */
export interface MemoryUse {
  readonly total: number;
  readonly used: number;
  readonly apps: readonly { readonly app: ServerApp; readonly bytes: number }[];
  /** The system, k3s and the page cache's share: used, minus every workload. */
  readonly rest: number;
}

export function memoryUse(values: ReadonlyMap<string, number>, apps: readonly ServerApp[]): MemoryUse | null {
  const total = values.get('memory_total_bytes');
  const used = values.get('memory_used_bytes');
  if (!total || used === undefined) return null;
  const known = labelsOf(values.keys(), 'workload_memory_bytes');
  const byApp = apps
    .map((app) => ({
      app,
      bytes: partsOf(app)
        .filter((key) => known.includes(key))
        .reduce((sum, key) => sum + (values.get(`workload_memory_bytes:${key}`) ?? 0), 0),
    }))
    .filter((row) => row.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  const measured = byApp.reduce((sum, row) => sum + row.bytes, 0);
  return { total, used, apps: byApp, rest: Math.max(0, used - measured) };
}

/** Bytes over the window from a rate series; null when nothing was recorded. */
export function totalOf(grid: Grid, metric: string): number | null {
  const known = (grid.mean.get(metric) ?? []).filter((value) => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) * grid.stepSeconds;
}

/** A series' highest step and when it was. */
export function peakOf(grid: Grid, values: readonly (number | null)[]): { value: number; at: number } | null {
  let best: { value: number; at: number } | null = null;
  values.forEach((value, index) => {
    if (value !== null && (best === null || value > best.value)) best = { value, at: stepAt(grid, index) };
  });
  return best;
}

export const stepAt = (grid: Grid, index: number): number => grid.start + index * grid.stepSeconds * 1000;
export const moments = (grid: Grid): number[] => Array.from({ length: grid.count }, (_, index) => stepAt(grid, index));

/** Days of history a forecast needs, and the days it looks at. */
export const FORECAST_LEAST = 7;
const FORECAST_DAYS = 28;

export interface DiskForecast {
  /** Bytes a day at the pace of the last weeks. */
  readonly perDay: number;
  /** Days until nothing is free at that pace; null when it is not growing. */
  readonly daysLeft: number | null;
}

/** The pace of the last 28 daily values as a straight line; null with less than a week of them. */
export function diskForecast(
  used: readonly (number | null)[],
  available: number | null | undefined,
): DiskForecast | null {
  const points = used
    .slice(-FORECAST_DAYS)
    .map((value, day) => ({ day, value }))
    .filter((point): point is { day: number; value: number } => point.value !== null);
  if (points.length < FORECAST_LEAST || available == null) return null;
  const mean = (pick: (point: { day: number; value: number }) => number): number =>
    points.reduce((sum, point) => sum + pick(point), 0) / points.length;
  const [day, value] = [mean((point) => point.day), mean((point) => point.value)];
  const spread = mean((point) => (point.day - day) ** 2);
  const perDay = mean((point) => (point.day - day) * (point.value - value)) / spread;
  return { perDay, daysLeft: perDay > 0 ? available / perDay : null };
}

/** "还能用 14 个月", or why that cannot be said. */
export function forecastWords(used: readonly (number | null)[], available: number | null | undefined): string {
  const forecast = diskForecast(used, available);
  if (forecast === null) return '记录满 7 天后，会估算还能用多久';
  if (forecast.daysLeft === null) return '最近 28 天没有变多';
  const days = Math.floor(forecast.daysLeft);
  if (days > 3 * 365) return '照现在的速度，够用三年以上';
  return `照现在的速度，还能用 ${days >= 60 ? `${String(Math.floor(days / 30))} 个月` : `${String(days)} 天`}`;
}

const step = (name: string, text: string, state: State = 'ok'): Omit<Step, 'pick' | 'href'> => ({ name, text, state });

function hostStep(report: HostReport): Omit<Step, 'pick' | 'href'> {
  const daemons = Object.entries(report.configured_daemons ?? report.daemons);
  const down = daemons.find(([name, daemon]) => daemon.state !== 'active' && !name.startsWith('cloudflared'));
  if (down) return step('主机', `${daemonName(down[0])}${daemonWords(down[1].state)}`, 'danger');
  if ((report.memory_used_percent ?? 0) >= 90) return step('主机', '内存快满了', 'warn');
  if ((report.disk_used_percent ?? 0) >= 90) return step('主机', '磁盘快满了', 'warn');
  if (report.host_components?.some((item) => item.state === 'outdated')) return step('主机', '组件要更新', 'warn');
  return step('主机', '正常');
}

/** How a service that does not serve yet, or no more, is reported. */
export const UNREADY: ReadonlySet<string> = new Set(['degraded', 'starting']);

const CLUSTER: Readonly<Partial<Record<HostReport['cluster']['state'], [text: string, state: State]>>> = {
  degraded: ['集群没有就绪', 'danger'],
  unavailable: ['集群连不上', 'unknown'],
  unknown: ['集群状态不明', 'unknown'],
};

/** Some services by how they stand: all of them run only when the list was read whole and each was seen running. */
function standing(
  report: HostReport,
  items: readonly WorkloadObservation[],
): { readonly running: number; readonly gap: string | null; readonly stopped: string } {
  const of = (state: WorkloadObservation['state']): number => items.filter((item) => item.state === state).length;
  const [unknown, stopped] = [of('unknown'), of('stopped')];
  return {
    running: of('ready'),
    gap: listGap(report) ?? (unknown > 0 ? `${String(unknown)} 个状态不明` : null),
    stopped: stopped > 0 ? `，${String(stopped)} 个停着` : '',
  };
}

function servicesStep(report: HostReport): Omit<Step, 'pick' | 'href'> {
  const cluster = CLUSTER[report.cluster.state];
  if (cluster !== undefined) return step('k3s', ...cluster);
  const services = report.workload_inventory?.workloads ?? [];
  const waiting = services.filter((item) => UNREADY.has(item.state)).length;
  if (waiting > 0) return step('k3s', `${String(waiting)} 个服务没有就绪`, 'danger');
  const { running, gap, stopped } = standing(report, services);
  if (gap !== null) return step('k3s', gap, 'unknown');
  if (services.length === 0) return step('k3s', '清单里没有服务', 'unknown');
  if (stopped !== '') return step('k3s', `${String(running)} 个在跑${stopped}`, 'idle');
  return step('k3s', `${String(running)} 个服务都在跑`);
}

function tunnelStep(report: HostReport): Omit<Step, 'pick' | 'href'> {
  const daemons = Object.entries(report.configured_daemons ?? report.daemons).filter(([name]) =>
    name.startsWith('cloudflared'),
  );
  const inside = (report.workload_inventory?.workloads ?? []).filter((item) => isTunnel(item.workload_key));
  const down =
    daemons.some(([, daemon]) => daemon.state !== 'active') || inside.some((item) => UNREADY.has(item.state));
  if (down) return step('隧道', '有一条不通', 'danger');
  const { running, gap, stopped } = standing(report, inside);
  if (gap !== null) return step('隧道', gap, 'unknown');
  const open = daemons.length + running;
  if (stopped !== '') return step('隧道', `${String(open)} 条通${stopped}`, 'idle');
  return open === 0 ? step('隧道', '没有观测', 'unknown') : step('隧道', `${String(open)} 条都通`);
}

/** A run as the owner API lists it, times as numbers. */
export interface Run {
  readonly job: string;
  readonly from: number;
  /** Null while it runs, when its end was not seen, and of one that failed because its job gave up on it. */
  readonly to: number | null;
  /** `retrying`: a try failed and the job goes on trying, so the run neither ended nor failed yet. */
  readonly state: 'running' | 'retrying' | 'succeeded' | 'failed' | 'unseen';
  readonly failure: string | null;
  readonly exitCode: number | null;
}

function jobsStep(report: HostReport, day: readonly Run[] | null): Omit<Step, 'pick' | 'href'> {
  const jobs = (report.workload_inventory?.jobs ?? []).filter((item) => item.suspended !== true);
  const failing = jobs.filter((item) => item.state === 'degraded').length;
  if (failing > 0) return step('定时任务', `${String(failing)} 个上次失败`, 'warn');
  const gap = listGap(report);
  if (day === null || day.length === 0) {
    if (gap !== null) return step('定时任务', gap, 'unknown');
    return jobs.length === 0
      ? step('定时任务', '没有观测', 'unknown')
      : step('定时任务', `${String(jobs.length)} 个上次都成功`);
  }
  const ended = day.filter((run) => run.state === 'succeeded' || run.state === 'failed');
  const good = ended.filter((run) => run.state === 'succeeded').length;
  // Without the list, only what was recorded before is known.
  return step('定时任务', `24 小时 ${String(good)}/${String(ended.length)} 成功`, gap === null ? 'ok' : 'unknown');
}

/** A daily copy may start late and take a while; older than this, a day was missed. */
const BACKUP_FRESH = 26 * HOUR;

function backupStep(report: HostReport, now: number): Omit<Step, 'pick' | 'href'> {
  const jobs = (report.workload_inventory?.jobs ?? []).filter(
    (item) => jobKind(item.workload_key) === 'backup' && item.suspended !== true,
  );
  const gap = listGap(report);
  if (jobs.length === 0) return step('数据备份', gap ?? '没有观测', 'unknown');
  const old = jobs.filter((item) => !(now - Date.parse(lastRun(item).success ?? '') <= BACKUP_FRESH)).length;
  if (old > 0) return step('数据备份', `${String(old)} 份超过一天`, 'warn');
  if (gap !== null) return step('数据备份', gap, 'unknown');
  return step('数据备份', `${String(jobs.length)} 份都在一天内`);
}

function releaseStep({ runtime }: HostReport): Omit<Step, 'pick' | 'href'> {
  if (!runtime) return step('发布', '没有观测', 'unknown');
  const settled = runtime.workloads.every((item) => item.release.state === 'ready');
  return settled ? step('发布', '版本都对') : step('发布', '还没完成', 'warn');
}

/** The strip: what a request or a job depends on, from the host outward. An old report proves nothing about now. */
export function serverSteps(
  report: HostReport,
  { fresh, day, now }: { fresh: boolean; day: readonly Run[] | null; now: number },
): Omit<Step, 'pick' | 'href'>[] {
  const all = [
    hostStep(report),
    servicesStep(report),
    tunnelStep(report),
    jobsStep(report, day),
    backupStep(report, now),
    releaseStep(report),
  ];
  return fresh ? all : all.map((each) => ({ ...each, state: 'unknown' }));
}

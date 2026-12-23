/**
 * Plain words for what a report names by alias. Workloads and jobs carry `<app>` or `<app>-<what>` as their alias; the
 * part after the app is one of the common words below, or is shown as it is. Nothing here names a private app: its
 * name comes from the switcher's rows, which only a page load carries.
 */
import { pageApps, type ShellApp } from '@ziyixi/ui-shell';
import { VPS_APPS } from './apps.ts';

/** The app that aliases without an app label are shown under. */
export const UNLABELLED = '-';

const WORDS: Readonly<Record<string, string>> = {
  backup: '备份',
  collector: '采集',
  'config-sync': '配置同步',
  console: '控制台',
  daily: '每日运行',
  delivery: '新版本送达',
  drill: '恢复演练',
  extract: '提取',
  flush: '落盘',
  gateway: '网关',
  ingest: '采集',
  'k3s-delivery': 'k3s 升级送达',
  observer: '上报',
  pages: '网页',
  restore: '恢复',
  'restore-drill': '恢复演练',
  runtime: '发布与运行时',
  'services-tunnel': '服务隧道',
  snapshot: '快照',
  structure: '整理',
  sync: '同步',
  tunnel: '隧道',
  weekly: '每周整理',
  worker: '后台处理',
};

const BACKUP = /(^|-)(backup|snapshot)$/;
const DRILL = /(^|-)drill$/;
/** What a scheduled job is for, as far as its alias says. */
export type JobKind = 'backup' | 'drill' | 'work';
export function jobKind(key: string): JobKind {
  if (BACKUP.test(key)) return 'backup';
  return DRILL.test(key) ? 'drill' : 'work';
}
export const isTunnel = (key: string): boolean => /(^|-)tunnel$/.test(key);

/** A private app's row, by its id, its host or its console (`<id>-console`). */
function privateName(app: string, rows: readonly ShellApp[]): string | undefined {
  const row =
    rows.find((each) => each.id === app || each.host === app) ??
    rows.find((each) => each.id.startsWith(`${app}-`) || each.host.startsWith(`${app}-`));
  return row?.name;
}

export function appTitle(app: string, rows: readonly ShellApp[] = pageApps()): string {
  if (app === UNLABELLED) return '未归属应用';
  return VPS_APPS[app] ?? privateName(app, rows) ?? app;
}

/** The app a job's alias alone points to, by the longest name of an app it begins with; for a job no report line labels. */
export function appOfAlias(key: string, rows: readonly ShellApp[] = pageApps()): string {
  const words = key.split('-');
  for (let length = words.length; length > 0; length -= 1) {
    const app = words.slice(0, length).join('-');
    if (Object.hasOwn(VPS_APPS, app) || privateName(app, rows) !== undefined) return app;
  }
  return UNLABELLED;
}

/** What a workload is inside its app: 备份, 服务隧道; 主服务 when its alias is the app itself. */
export function partTitle(key: string, app: string): string {
  if (key === app) return '主服务';
  const part = app !== UNLABELLED && key.startsWith(`${app}-`) ? key.slice(app.length + 1) : key;
  return WORDS[part] ?? part;
}

const FAILURES: Readonly<Record<string, string>> = {
  oom_killed: '超出内存上限被终止',
  deadline_exceeded: '超过运行时限',
  evicted: '被节点驱逐',
  error: '出错退出',
};
/** Why a run failed, in words, with its exit code when there is one; null when the report did not say. */
export function failureWords(failure: string | null | undefined, exitCode: number | null | undefined): string | null {
  if (!failure) return null;
  const code = exitCode == null ? '' : `（退出码 ${String(exitCode)}）`;
  return `${FAILURES[failure] ?? failure}${code}`;
}

const DAEMONS: Readonly<Record<string, string>> = {
  k3s: 'k3s',
  ssh: 'SSH 登录',
  cloudflared: '主机隧道',
};
export const daemonName = (name: string): string => DAEMONS[name] ?? name;
const DAEMON_STATES: Readonly<Record<string, string>> = {
  active: '在运行',
  inactive: '没有运行',
  failed: '出错停下',
  missing: '没有找到',
  unknown: '状态不明',
  activating: '正在启动',
  deactivating: '正在停止',
};
export const daemonWords = (state: string): string => DAEMON_STATES[state] ?? state;

/** `host_arm`, `host_converge`, `release` and `runtime` codes are only in rows recorded before Flux released the services. */
const CHANGES: Readonly<Record<string, string>> = {
  cluster_degraded: '集群有问题',
  cluster_unavailable: '集群连不上',
  cluster_unknown: '集群状态不明',
  deployment_pending: '发布还没完成',
  disk_high: '磁盘用了九成以上',
  first_receipt: '第一次收到报告',
  host_arm_refused: '主机更新没有被接受',
  host_component_outdated: '主机组件需要更新',
  host_converge_blocked: '主机更新重试多次',
  host_converge_failed: '主机更新失败',
  host_converge_in_progress: '主机正在更新',
  host_converge_locked: '主机更新已锁定',
  memory_high: '内存用了九成以上',
  newsletter_paused: '每日简报暂停接收',
  newsletter_unavailable: '每日简报引擎不可用',
  newsletter_unknown: '每日简报有结果待确认',
  release_failed: '发布失败',
  release_held: '发布暂停',
  release_in_progress: '正在发布',
  runtime_comparison_unavailable: '无法核对运行配置',
  runtime_drift: '运行配置和代码不一致',
  runtime_repair_manual: '运行配置需要人工修复',
  workload_image_pull_failed: '有服务拿不到镜像',
  workload_inventory_incomplete: '服务清单不完整',
  workload_job_failed: '有定时任务失败',
  workload_unready: '有服务没有就绪',
};
/** What every release does on its way: no trouble by itself. */
const ROUTINE = new Set(['deployment_pending', 'first_receipt', 'host_converge_in_progress', 'release_in_progress']);
export const isRoutine = (code: string): boolean => ROUTINE.has(code);

/** A change's code in words; `resolved_<code>` is the end of one. */
export function changeWords(code: string): string {
  if (code.startsWith('resolved_')) return `${changeWords(code.slice('resolved_'.length))}，已恢复`;
  const daemon = /^daemon_(.+)_([a-z]+)$/.exec(code);
  if (daemon) return `${daemonName(daemon[1] ?? '')}${daemonWords(daemon[2] ?? '')}`;
  return CHANGES[code] ?? code;
}

import type { State } from '@ziyixi/ui-charts';

/** Fixed vocabulary only. Observation data never supplies HTML or UI commands. */
const LABELS: Readonly<Record<string, string>> = {
  never_seen: '尚未接入',
  fresh: '观测及时',
  stale: '观测延迟',
  missing: '主机报告已中断',
  active: '运行中',
  running: '运行中',
  accepting: '可接收',
  unsupported: '未支持',
  unhealthy: '异常',
  starting: '启动中',
  stopped: '已停止',
  inactive: '未运行',
  failed: '故障',
  activating: '启动中',
  deactivating: '停止中',
  unknown: '未知',
  ready: '就绪',
  pending: '发布未完成',
  accepted: '请求已登记',
  applying: '正在应用',
  verifying: '正在核验',
  held: '暂停待处理',
  paused: '发布暂停',
  degraded: '需要关注',
  unavailable: '不可用',
  healthy: '进程健康',
  draining: '排空中',
  frozen: '已冻结',
  resumed: '已恢复',
  current: '最新',
  outdated: '需更新',
  converged: '已收敛',
  already_converged: '已是最新',
  rolled_back: '已回滚',
  refused: '已拒绝',
  received: '已接收',
  echoing: '等待确认',
  converging: '收敛中',
  confirming: '变更后确认',
};
export const label = (value: string): string => LABELS[value] ?? value;

const STATES: Readonly<Record<string, State>> = {
  fresh: 'ok',
  active: 'ok',
  running: 'ok',
  accepting: 'ok',
  ready: 'ok',
  healthy: 'ok',
  clean: 'ok',
  current: 'ok',
  converged: 'ok',
  already_converged: 'ok',
  failed: 'danger',
  unhealthy: 'danger',
  unavailable: 'danger',
  missing: 'danger',
  stopped: 'danger',
  manual_required: 'danger',
  rolled_back: 'danger',
  refused: 'danger',
  unknown: 'unknown',
  never_seen: 'unknown',
  unsupported: 'unknown',
};
/** How bad a state word is; anything not listed is "needs attention", never silently healthy. */
export const stateOf = (value: string): State => STATES[value] ?? 'warn';

const MOMENT = { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false } as const;
/** "12/21 14:05" in the reader's clock. */
export function time(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString('zh-CN', MOMENT) : '暂无观测';
}
export function percent(value: number | null | undefined): string {
  return value == null ? '未知' : `${value.toFixed(1)}%`;
}

/** Binary steps under their everyday names: 16 GB of memory is 16 × 1024³ bytes. */
const BINARY = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
/** The binary unit a value reads best in: its exponent and divisor. */
export function byteUnit(value: number): { name: string; divisor: number } {
  let exponent = 0;
  while (exponent < BINARY.length - 1 && Math.abs(value) >= 1024 ** (exponent + 1)) exponent += 1;
  return { name: BINARY[exponent] ?? 'B', divisor: 1024 ** exponent };
}
/** Three significant digits at most; whole bytes stay whole. */
function scaled(value: number, divisor: number): string {
  const x = value / divisor;
  if (divisor === 1) return String(Math.round(x));
  return x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
}
export function bytes(value: number | null | undefined): string {
  if (value == null) return '未知';
  const unit = byteUnit(value);
  return `${scaled(value, unit.divisor)} ${unit.name}`;
}
/** "6.00 / 15.6 GiB": both sides in the larger value's unit. */
export function bytesOf(used: number, total: number): string {
  const unit = byteUnit(Math.max(used, total));
  return `${scaled(used, unit.divisor)} / ${scaled(total, unit.divisor)} ${unit.name}`;
}
export function rate(value: number | null | undefined): string {
  return value == null ? '未知' : `${bytes(value)}/s`;
}
export function load(value: number | null | undefined): string {
  return value == null ? '未知' : value.toFixed(2);
}
export function cores(value: number | null | undefined): string {
  if (value == null) return '未知';
  if (value === 0) return '0 核';
  return `${value >= 1 ? value.toFixed(2) : String(Number(value.toPrecision(2)))} 核`;
}

/** How long a run took: "45 秒", "7 分", "1 小时 9 分", "2 天 3 小时". */
export function span(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${String(Math.max(0, seconds))} 秒`;
  if (seconds < 3_600) return `${String(Math.round(seconds / 60))} 分`;
  return duration(seconds).replace(' 分钟', ' 分').replace(' 0 分', '');
}

/** "3 天 4 小时", "5 小时 12 分钟", "8 分钟": two units at most. */
export function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours > 0) return `${hours} 小时 ${minutes % 60} 分钟`;
  return `${minutes} 分钟`;
}
export function ago(value: string | null | undefined, now: number): string {
  if (!value) return '暂无观测';
  const seconds = Math.max(0, (now - Date.parse(value)) / 1000);
  return seconds < 60 ? '刚刚' : `${duration(seconds).split(' ').slice(0, 2).join(' ')}前`;
}

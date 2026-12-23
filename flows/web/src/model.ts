import { Run_Origin as Origin, Run_State as State, RunStep_State as StepState } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { FlowStep_Kind as Kind, type FlowStep } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { dayOf, shiftDay } from '@ziyixi/ui-kit';
import { APPS, appUrl } from '@ziyixi/ui-shell';

export const stateWords: Readonly<Record<number, string>> = {
  [State.UNSPECIFIED]: '状态未知',
  [State.DONE]: '已完成',
  [State.RUNNING]: '运行中',
  [State.QUIET]: '没打扰你',
  [State.FAILED]: '没跑完',
};
export const stepWords: Readonly<Record<number, string>> = {
  [StepState.UNSPECIFIED]: '未执行',
  [StepState.RUNNING]: '进行中',
  [StepState.DONE]: '已完成',
  [StepState.FAILED]: '失败',
  [StepState.SUBSTITUTED]: '已用备用结果',
};
export const origins: Readonly<Record<number, string>> = {
  [Origin.UNSPECIFIED]: '未知来源',
  [Origin.ASSISTANT]: '助理',
  [Origin.PAGE]: '网页',
  [Origin.SHARE]: '手机分享',
  [Origin.FLOW]: '自动触发',
};
export const kindWords: Readonly<Record<number, string>> = {
  [Kind.UNSPECIFIED]: '步骤',
  [Kind.CALL]: '调用接口',
  [Kind.ASK]: '询问模型',
  [Kind.WAIT]: '等待结果',
  [Kind.SWITCH]: '选择分支',
  [Kind.RECORD]: '记录原因',
};
export const nodeMethod = (step: FlowStep) => step.method || kindWords[step.kind] || '步骤';
export const cost = (amount: number) => '$' + amount.toLocaleString('zh-CN', { maximumFractionDigits: 6 });
export const runPath = (name: string) => '/runs/' + encodeURIComponent(name.split('/').at(-1) ?? '');
export const flowOf = (name: string) => name.split('/runs/')[0] ?? '';

export const at = (stamp?: Timestamp) => (stamp ? timestampMs(stamp) : undefined);
export const dayText = (day: string) => day.slice(5).replace('-', '/');
export function timeText(stamp?: Timestamp) {
  if (!stamp) return '时间未知';
  const date = new Date(timestampMs(stamp));
  const today = dayOf(new Date());
  const day = dayOf(date);
  const label =
    day === today
      ? '今天'
      : day === shiftDay(today, -1)
        ? '昨天'
        : date.toLocaleDateString('zh-CN', {
            month: 'short',
            day: 'numeric',
            ...(today.slice(0, 4) !== day.slice(0, 4) ? { year: 'numeric' } : {}),
          });
  return label + ' ' + date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function duration(ms: number) {
  if (ms < 100) return '不到 0.1 秒';
  if (ms < 59_950) return String(Math.round(ms / 100) / 10) + ' 秒';
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return (
    (minutes >= 60 ? String(Math.floor(minutes / 60)) + ' 小时 ' : '') +
    String(minutes % 60) +
    ' 分 ' +
    String(seconds % 60).padStart(2, '0') +
    ' 秒'
  );
}

export function elapsed(start?: Timestamp, end?: Timestamp) {
  if (!start) return '未开始';
  return end ? duration(timestampMs(end) - timestampMs(start)) : '进行中';
}

export const spanDays = (today: string, count: number) =>
  Array.from({ length: count }, (_, index) => shiftDay(today, index - count + 1));

export const filters = ['ALL', 'RUNNING', 'DONE', 'QUIET', 'FAILED'] as const;
export type Filter = (typeof filters)[number];
export function filterFor(state: Filter, day: string) {
  const terms = state === 'ALL' ? [] : ['state = ' + state];
  if (day) {
    const midnight = (date: string) => new Date(date + 'T00:00:00').toISOString();
    terms.push('create_time >= "' + midnight(day) + '"', 'create_time < "' + midnight(shiftDay(day, 1)) + '"');
  }
  return terms.join(' AND ');
}

export function dayFromHash(hash: string) {
  const value = new URLSearchParams(hash.split('?')[1]).get('day') ?? '';
  const date = new Date(value + 'T12:00:00');
  return Number.isFinite(date.valueOf()) && dayOf(date) === value ? value : '';
}

export const fromShare = (hash: string) => new URLSearchParams(hash.slice(1)).get('u') ?? '';

/** A quick form check. The service enforces the public URL policy before it starts any work. */
export function safeLink(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    url.hostname.includes('.') &&
    !/^[\d.]+$/u.test(url.hostname)
  );
}

/** Run text and step output are inert. Only the dedicated result URI may link to another owner app. */
export function destination(value: string) {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  const found = APPS.find(
    (app) => ['books', 'tasks', 'watch'].includes(app.id) && appUrl(app, window.location).startsWith(url.origin + '/'),
  );
  return found && { href: url.href, title: '打开' + found.name };
}

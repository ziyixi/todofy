/** Times and results in the page's words. */
import type { Call } from '@ziyixi/proto/api/ui/v1/program_pb';
import { timestampDate, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import type { TagTone } from '@ziyixi/ui-kit';

const MINUTE = 60_000;
const TIME = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const DAY = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

/** `刚刚`, `14 分钟前`, `今天 09:12`, `12/3 09:12`. */
export function when(time: Timestamp | undefined, now: Date): string {
  if (time === undefined) return '';
  const at = timestampDate(time);
  const minutes = Math.floor((now.getTime() - at.getTime()) / MINUTE);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${String(minutes)} 分钟前`;
  const day = at.toDateString() === now.toDateString() ? '今天' : DAY.format(at);
  return `${day} ${TIME.format(at)}`;
}

const REFUSALS: Readonly<Record<string, string>> = {
  NOT_GRANTED: '没有权限',
  PAGE_ONLY: '只能在网页上做',
  RATE_LIMITED: '太频繁',
  IDEMPOTENCY_KEY_REQUIRED: '缺编号',
  IDEMPOTENCY_KEY_REUSED: '编号重复',
  ANSWER_UNKNOWN: '上次结果不明',
};

/** How a call ended, in a word and its colour. */
export function resultOf({ httpStatus: status, refusal, replayed }: Call): { text: string; tone: TagTone } {
  if (refusal !== '') return { text: `拒绝：${REFUSALS[refusal] ?? refusal}`, tone: 'warn' };
  if (status === 0) return { text: '没等到结果', tone: 'neutral' };
  if (status < 400) return { text: replayed ? '成功（重复）' : '成功', tone: 'ok' };
  return {
    text: `${status < 500 ? '应用没接受' : '应用出错'} ${String(status)}`,
    tone: status < 500 ? 'warn' : 'danger',
  };
}

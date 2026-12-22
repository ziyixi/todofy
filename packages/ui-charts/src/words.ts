/** The step numbers of a strip: ① to ⑳, then plain digits. */
export function stepNumber(index: number): string {
  return index < 20 ? String.fromCodePoint(0x2460 + index) : `${index + 1}`;
}

/** How something stands, in the four shapes the overviews use. */
export type State = 'ok' | 'warn' | 'danger' | 'idle' | 'unknown';

export const STATE_WORDS: Readonly<Record<State, string>> = {
  ok: '正常',
  warn: '有小问题',
  danger: '中断',
  idle: '没有活动',
  unknown: '还不知道',
};

/** How flows are phrased in one line (流程 cards). */
import type { Freshness, FlowSummary, Level } from '../../../worker/src/api-types.ts';
import { formatDayHour, formatDayTime } from './format';
import { LEVEL } from './labels';

/** The freshness of a flow in one phrase: "端到端成功 今天 09:06", "内容检查 今天 07:00". */
export function freshnessText(freshness: Freshness, now: Date): string | null {
  switch (freshness.kind) {
    case 'canary':
      return freshness.at ? `端到端成功 ${formatDayTime(freshness.at, now)}` : '金丝雀还没有成功记录';
    case 'content_check':
      return freshness.at ? `内容检查 ${formatDayTime(freshness.at, now)}` : '还没有完整内容检查记录';
    case 'activity':
      return freshness.at ? `最近有请求 ${formatDayHour(freshness.at, now)}` : '还没有观察到活动';
    // `digest` proved the retired daily task in Tasks; Home no longer sends it, so it says nothing.
    case 'digest':
    case 'none':
      return null;
  }
}

/**
 * A flow's mark (design §3.3): its rolled-up level, except that a flow seeing fewer than half of its
 * stages never shows the green dot: ○ 部分接入 replaces 正常 only. Any other level (故障, 未知, 需关注,
 * 已暂停) is shown as it is, partial or not.
 */
export function flowMark(summary: Pick<FlowSummary, 'level' | 'partial'>): { level: Level; word: string } {
  if (summary.partial && summary.level === 'ok') return { level: 'unmonitored', word: '部分接入' };
  return { level: summary.level, word: LEVEL[summary.level].word };
}

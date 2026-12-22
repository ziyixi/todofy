/** How flows and their stages are phrased in one line (流程). */
import type {
  Flow,
  Freshness,
  FlowState,
  FlowSummary,
  Level,
  Stage,
  StageState,
} from '../../../worker/src/api-types.ts';
import { formatDayHour, formatDayTime, formatNumber } from './format';
import { counterShort, isKnownCounter, LEVEL } from './labels';
import { sortedByOrder, type Reg } from './registry';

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

/**
 * The one fact a stage node shows under its level word: a counter, the probe, today's requests, or
 * when its app was last read ("可达 · 14:30 检查"); never the level word again.
 */
export function stageCount(stage: Stage, state: StageState | undefined, now: Date): string {
  if (!state || state.level === 'unmonitored' || state.level === 'link') return '—';
  const counter = state.counters.find((candidate) => isKnownCounter(candidate.name));
  if (counter) return counterShort(counter.name, counter.value);
  if (state.probe) {
    if (state.probe.ok === null) return '尚未检查';
    return state.probe.http_status !== null
      ? `HTTP ${state.probe.http_status}${state.probe.latency_ms !== null ? ` · ${formatNumber(Math.round(state.probe.latency_ms))} ms` : ''}`
      : '无法访问';
  }
  if (state.analytics) return `今日 ${formatNumber(state.analytics.requests)} 次请求`;
  if (stage.entry === null || state.checked_at === null) return '—';
  const at = formatDayTime(state.checked_at, now);
  if (state.reason === 'unreachable') return `无法连接 · ${at} 检查`;
  if (state.reason === 'stale' || state.reason === 'tick_stale') return `上次 ${at}`;
  return `可达 · ${at} 检查`;
}

/** When a flow last went through from end to end, in one sentence. */
export function freshLine(state: FlowState, now: Date): string {
  const fresh = state.freshness;
  if (fresh.kind === 'canary') {
    const at = fresh.at ? `${formatDayTime(fresh.at, now)}（金丝雀）` : '还没有成功记录';
    return `最后一次端到端成功：${at} · 近 ${fresh.runs} 次运行 ${fresh.ok_runs} 次成功`;
  }
  if (fresh.kind === 'none') return state.partial ? '无法判断新鲜度：部分阶段尚未接入' : '没有新鲜度数据';
  return freshnessText(fresh, now) ?? '';
}

/** The flows by business group, in the registry's order; a group without flows is left out. */
export function flowGroups(reg: Reg): { readonly name: string; readonly flows: readonly Flow[] }[] {
  return sortedByOrder(reg.flow_groups)
    .map((group) => ({ name: group.name, flows: sortedByOrder(reg.flows.filter((flow) => flow.group === group.id)) }))
    .filter(({ flows }) => flows.length > 0);
}

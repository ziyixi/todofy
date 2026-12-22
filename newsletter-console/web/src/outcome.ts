/** How a run and its day ended, in words: shared by the first screen and the run pages. */
import type { DayStatus } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import { failureKind, nodeNameById, stopReason, wholeSeconds, type Word } from './format.ts';

/** What stopped a run, in one line: 选题超出节点预算（用时 161 秒 / 预算 150 秒）. */
export function stopSentence(run: Run): string {
  const failure = run.failure;
  if (failure?.node_id) {
    const timed =
      (failure.kind === 'node_budget' || failure.kind === 'run_deadline') && failure.budget_seconds
        ? `（用时 ${wholeSeconds(failure.elapsed_seconds)} / 预算 ${wholeSeconds(failure.budget_seconds)}）`
        : '';
    return `${nodeNameById(failure.node_id)}${failureKind(failure.kind, failure.error_code)}${timed}`;
  }
  return stopReason(run.stop_reason) ?? failureKind(failure?.kind, run.stop_reason || failure?.error_code);
}

/** A day's mark: ● 已投递 · ◆ 结果未确认 · ■ 未发出 · ▲ 已生成未投递 · ○ 尚未运行. */
export function dayMark(day: DayStatus): Word {
  if (!day.run) return { label: '尚未运行', tone: 'none' };
  switch (day.run_state) {
    case 'queued':
    case 'running':
      return { label: '运行中', tone: 'unknown' };
    case 'blocked':
    case 'failed':
      return { label: '未发出', tone: 'bad' };
    case 'ready':
      switch (day.delivery_state) {
        case 'provider_accepted':
          return { label: '已投递', tone: 'ok' };
        case 'unknown':
        case 'submitting':
          return { label: '结果未确认', tone: 'unknown' };
        case 'rejected':
          return { label: '未发出', tone: 'bad' };
        default:
          return { label: '已生成未投递', tone: 'warn' };
      }
    default:
      return { label: day.run_state ?? '状态未记录', tone: 'warn' };
  }
}

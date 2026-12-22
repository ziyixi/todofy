import type { ReactElement } from 'react';
import {
  BREAKDOWN_UNCLASSIFIED,
  GUARD_SHED_PERCENT,
  QUOTA_CRITICAL_PERCENT,
  QUOTA_SHOW_REMAINING,
  type QuotaBreakdownItem,
  type QuotaPeriod,
  type QuotaPlan,
  type QuotaRow,
} from '../../../worker/src/api-types.ts';
import { formatDayTime, formatPercent, formatQuantity } from '../lib/format';
import { PERIODS, QUOTA, type Tone } from '../lib/labels';
import { nameOf, resourceOf, unclassifiedLabel, unregisteredLabel, workerOf, type Reg } from '../lib/registry';
import { Pill, Table } from './ui';

const PERIOD_ORDER: readonly QuotaPeriod[] = ['daily', 'monthly', 'storage'];

/** Judged on the measured value like the Worker's guard, not on `percent` (rounded: 79.95 reads 80.0). */
function reaches(row: QuotaRow, percent: number): boolean {
  return row.used !== null && row.limit > 0 && row.used * 100 >= row.limit * percent;
}

/**
 * What is left of the allowance, rounded down (never overstates the headroom), for the rows that state
 * it (QUOTA_SHOW_REMAINING: Workers AI); null for the others and without data.
 */
export function quotaRemaining(row: QuotaRow): number | null {
  if (!QUOTA_SHOW_REMAINING.includes(row.id) || row.used === null) return null;
  return Math.max(0, Math.floor(row.limit - row.used));
}

export function quotaTone(row: QuotaRow): { tone: Tone; label: string } {
  if (row.percent === null || row.used === null) return { tone: 'neutral', label: '无数据' };
  if (reaches(row, QUOTA_CRITICAL_PERCENT)) return { tone: 'danger', label: `超过 ${QUOTA_CRITICAL_PERCENT}%` };
  if (reaches(row, GUARD_SHED_PERCENT)) return { tone: 'warn', label: `超过 ${GUARD_SHED_PERCENT}%` };
  return { tone: 'ok', label: '正常' };
}

/** "昨天 16:45 的读数": a storage reading kept from an earlier answer; null for one of the newest answer. */
export function keptReading(row: QuotaRow | undefined): string | null {
  return row?.measured_at === undefined ? null : `${formatDayTime(row.measured_at)} 的读数`;
}

/**
 * A breakdown name. A D1/DO/R2 item the Worker joined to the registry (`kind`): "MailCoordinator ·
 * Mail Hero", "未登记 · 55c248f9" worded as in the resource table, or 未归类 without the dimension.
 * Otherwise a script with its entry, or the raw key (unknown scripts, Workers AI models, responses without `kind`).
 */
export function breakdownName(reg: Reg, item: QuotaBreakdownItem): string {
  if (item.kind !== undefined) {
    const def = resourceOf(reg, item.resource);
    if (def) return `${def.name} · ${nameOf(reg, def.entry)}`;
    // A resource this page's registry does not know yet (a newer Worker build): its id, never 未登记.
    if (item.resource) return item.resource;
    // Measured without its database/namespace/bucket: 未归类 (R2: 未归类操作, like the table), not an ID.
    if (item.name === BREAKDOWN_UNCLASSIFIED) return unclassifiedLabel(item.kind);
    return unregisteredLabel(item.kind, item.name);
  }
  const worker = workerOf(reg, item.name);
  return worker ? `${item.name}（${nameOf(reg, worker.entry)}）` : item.name;
}

/** The linear estimate to the end of the quota's period, worded for the plan; null without one. */
export function forecastOf(row: QuotaRow, plan: QuotaPlan): ReactElement | null {
  if (row.projected === null || row.projected_percent === null) return null;
  const isPaidMonthly = plan === 'paid' && row.period === 'monthly';
  const periodWord = row.period === 'daily' ? '本 UTC 日' : isPaidMonthly ? '本账期' : '本月';
  const exceedText = isPaidMonthly
    ? '，按此速度将超出包含量；超出后 Workers / Durable Objects 会被消费上限全部拦截到账期结束'
    : '，按此速度将超出上限';
  return (
    <span className={row.projected_percent >= 100 ? 'text-warn' : 'muted'}>
      按当前速度线性估算，{periodWord}结束约 {formatQuantity(row.projected, row.unit)}（
      {formatPercent(row.projected_percent)}）{row.projected_percent >= 100 ? exceedText : ''}
    </span>
  );
}

/** What the plan says about a line, beside its numbers. */
export function quotaNotes(row: QuotaRow, plan: QuotaPlan): string[] {
  const kept = keptReading(row);
  return [
    ...(row.truncated ? ['已用是下限：查询结果已达行数上限。'] : []),
    ...(kept === null ? [] : [`这是${kept}：今天（UTC）还没有新的。`]),
    ...(plan === 'paid' && row.id === 'ai_neurons' ? ['每天 1 万 neurons 以内免费，超出按量计费。'] : []),
    ...(plan === 'paid' && row.id === 'do_requests'
      ? ['已按命名空间归属剔除跨 Worker 的 Service Binding 调用；分析接口按 RPC 调用与闹钟计，账单按会话计。']
      : []),
  ];
}

/** Whether a group counts for the guard; a mixed group (每日, with Workers AI) names its exceptions. */
function groupGuardNote(items: readonly QuotaRow[]): string {
  if (items.every((row) => row.guard_trigger)) return '，计入自动降载';
  if (!items.some((row) => row.guard_trigger)) return '，不触发降载';
  const except = items.filter((row) => !row.guard_trigger).map((row) => QUOTA[row.id] ?? row.id);
  return `，计入自动降载（${except.join('、')} 除外）`;
}

/** When a period's lines start again, and what their guard does. */
function periodNote(period: QuotaPeriod, items: readonly QuotaRow[], plan: QuotaPlan): string {
  if (plan === 'paid' && period === 'monthly') return '按订阅账期累计，跨自然月不清零；只提醒，不触发降载';
  if (plan === 'paid' && period === 'daily') return '每天 00:00 UTC 重置；超出按量计费，不触发降载';
  return `${PERIODS[period].note}${groupGuardNote(items)}`;
}

/** The account's allowances under a plan in numbers, one table a period (每日 / 每月 / 存储) with its reset rule. */
export function QuotaTables({ rows, plan }: { rows: readonly QuotaRow[]; plan: QuotaPlan }) {
  const groups = PERIOD_ORDER.map((period) => ({ period, items: rows.filter((row) => row.period === period) })).filter(
    (group) => group.items.length > 0,
  );
  return groups.map(({ period, items }) => (
    <section key={period} aria-labelledby={`quota-${period}`}>
      <h4 id={`quota-${period}`}>{PERIODS[period].title}</h4>
      <p className="small muted">{periodNote(period, items, plan)}</p>
      <Table
        caption={`${PERIODS[period].title}额度`}
        columns={[
          { label: '项目' },
          { label: '已用', num: true },
          { label: '上限', num: true },
          { label: '占比', num: true },
          { label: '照现在的速度', num: true },
        ]}
        rows={items.map((row) => {
          const { tone, label } = quotaTone(row);
          const kept = keptReading(row);
          return {
            key: row.id,
            cells: [
              QUOTA[row.id],
              <span key="used">
                {row.used === null ? '无数据' : formatQuantity(row.used, row.unit)}
                {kept === null ? null : <span className="muted">（{kept}）</span>}
              </span>,
              formatQuantity(row.limit, row.unit),
              <span key="percent">
                {row.percent === null ? '—' : formatPercent(row.percent)}{' '}
                {tone === 'warn' || tone === 'danger' ? <Pill tone={tone}>{label}</Pill> : null}
              </span>,
              row.projected_percent === null ? '—' : formatPercent(row.projected_percent),
            ],
          };
        })}
      />
    </section>
  ));
}

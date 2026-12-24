/** 模型: Newsletter's own ledger of its calls as charts and figures. Pure functions. */
import type { BarsOptions, Colour, Fact, HistoryOptions, Share } from '@ziyixi/ui-charts';
import type { ModelUsageDay, ModelUsageNode, UsageTotals } from '@ziyixi/proto/newsletter/ui/v1/model_call_wire';
import type { SummarizeModelUsageResponse } from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_wire';
import { budgetSeconds, count, issueDate, microUsd, nodeNameById, wholeSeconds } from './format.ts';
import { datesBetween, dayStart } from './times.ts';

/** At most this many models have a colour of their own; the rest are added up as 其他. */
const COLOURS: readonly Colour[] = [1, 5, 3, 2, 4];
export const OTHER = '其他';
const UNNAMED = '没有记录型号';

export const tokensOf = (usage: UsageTotals | undefined): number =>
  (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0);

/** The models, the one with the most tokens of the whole ledger first, so a colour stays when the time changes. */
export function modelsOf(days: readonly ModelUsageDay[]): string[] {
  const totals = new Map<string, number>();
  for (const { model, usage } of days) {
    const name = model || UNNAMED;
    totals.set(name, (totals.get(name) ?? 0) + tokensOf(usage));
  }
  return [...totals].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

/** The tokens of every day since the first, by model. */
export function usageHistory(
  days: readonly ModelUsageDay[],
  today: string,
): Pick<HistoryOptions, 'at' | 'to' | 'series' | 'label' | 'format'> {
  const oldest = days.reduce((first, { issue_date: date = '' }) => (date && date < first ? date : first), today);
  const dates = datesBetween(oldest, today);
  const place = new Map(dates.map((date, index) => [date, index]));
  const models = modelsOf(days);
  const own = models.length > COLOURS.length ? models.slice(0, COLOURS.length - 1) : models;
  const names = own.length < models.length ? [...own, OTHER] : own;
  const values = new Map(names.map((name) => [name, dates.map(() => 0)]));
  for (const { issue_date: date, model, usage } of days) {
    const name = model || UNNAMED;
    const line = values.get(own.includes(name) ? name : OTHER);
    const at = place.get(date ?? '');
    if (line !== undefined && at !== undefined) line[at]! += tokensOf(usage);
  }
  const end = new Date(dayStart(today));
  return {
    label: '这段时间用了多少 tokens，按型号',
    at: dates.map(dayStart),
    to: end.setDate(end.getDate() + 1),
    series: names.map((name, index) => ({
      name,
      colour: name === OTHER ? 'neutral' : (COLOURS[index] ?? 7),
      values: values.get(name) ?? [],
    })),
    format: count,
  };
}

/** 60%, of what was read. */
export function cachedShare(usage: UsageTotals | undefined): string | null {
  const input = usage?.input_tokens ?? 0;
  return input > 0 ? `${Math.round(((usage?.cached_input_tokens ?? 0) / input) * 100)}%` : null;
}

/** The line under the bar: what the time that is read comes to. */
export function usageFacts({ totals }: SummarizeModelUsageResponse): Fact[] {
  const failed = totals?.failed_count ? `，失败 ${count(totals.failed_count)} 次` : '';
  const cached = cachedShare(totals);
  const cost = microUsd(totals?.estimated_cost_microusd);
  return [
    { name: '调用', value: `${count(totals?.call_count ?? 0)} 次${failed}` },
    { name: '读入', value: `${count(totals?.input_tokens ?? 0)} tokens` },
    ...(cached === null ? [] : [{ name: '其中缓存命中', value: cached }]),
    { name: '写出', value: `${count(totals?.output_tokens ?? 0)} tokens` },
    ...(cost === null ? [] : [{ name: '按 API 价估算', value: cost }]),
    ...(totals?.partial_count
      ? [{ name: '用量没有记全', value: `${count(totals.partial_count)} 次，数字是下限` }]
      : []),
  ];
}

/** One step of a run and its calls, whatever each was for. */
export interface StepUsage {
  readonly id: string;
  readonly purposes: readonly ModelUsageNode[];
  readonly tokens: number;
  readonly calls: number;
  readonly failed: number;
  /** The longest one call took, and what the step may take. */
  readonly longest: number | undefined;
  readonly budget: number | undefined;
}

const sumOf = (nodes: readonly ModelUsageNode[], value: (node: ModelUsageNode) => number | undefined): number =>
  nodes.reduce((sum, node) => sum + (value(node) ?? 0), 0);

export function stepUsage(nodes: readonly ModelUsageNode[]): StepUsage[] {
  const steps = new Map<string, ModelUsageNode[]>();
  for (const node of nodes) steps.set(node.node_id ?? '', [...(steps.get(node.node_id ?? '') ?? []), node]);
  return [...steps].map(([id, purposes]) => {
    const times = purposes.flatMap(({ max_seconds: most }) => (most === undefined ? [] : [most]));
    return {
      id,
      purposes,
      tokens: sumOf(purposes, ({ usage }) => tokensOf(usage)),
      calls: sumOf(purposes, ({ usage }) => usage?.call_count),
      failed: sumOf(purposes, ({ usage }) => usage?.failed_count),
      longest: times.length === 0 ? undefined : Math.max(...times),
      budget: purposes.find(({ budget_seconds: budget }) => budget)?.budget_seconds,
    };
  });
}

/** What each step used, the most first. */
export function stepBars(steps: readonly StepUsage[], open: (id: string) => void): BarsOptions {
  const parts = steps
    .toSorted((a, b) => b.tokens - a.tokens)
    .map(({ id, tokens, calls, failed }): Share => ({
      name: nodeNameById(id),
      value: tokens,
      text: count(tokens),
      sub: `${count(calls)} 次${failed > 0 ? `，失败 ${count(failed)}` : ''}`,
      pick: () => open(id),
    }));
  return { label: '每一步用了多少 tokens', parts };
}

/** How near its limit the slowest call of each step came, the nearest first. */
export function limitBars(steps: readonly StepUsage[], open: (id: string) => void): BarsOptions {
  const share = ({ longest = 0, budget }: StepUsage): number => (budget ? longest / budget : 0);
  const parts = steps
    .filter(({ longest, budget }) => longest !== undefined && budget)
    .toSorted((a, b) => share(b) - share(a))
    .map((step): Share => ({
      name: nodeNameById(step.id),
      value: step.longest ?? 0,
      text: budgetSeconds(step.longest ?? 0),
      sub: `限 ${wholeSeconds(step.budget)}`,
      fill: share(step),
      colour: share(step) > 1 ? 'danger' : share(step) > 0.8 ? 'warn' : 1,
      pick: () => open(step.id),
    }));
  return { label: '每一步最慢的一次离时限多远', parts };
}

export const spanText = ({ first_issue_date: first, last_issue_date: last }: SummarizeModelUsageResponse): string =>
  first === last ? issueDate(first) : `${issueDate(first)}到${issueDate(last)}`;

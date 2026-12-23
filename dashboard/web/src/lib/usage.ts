/**
 * 用量's numbers as its charts draw them (docs/design.md §20), from GetCloudflareView and GetUsageHistory: who used the
 * account's requests today and on each of the last days. Pure functions.
 */
import { SERIES_ORDER, type Colour, type ColumnSeries } from '@ziyixi/ui-charts';
import type { CloudflareView, UsageConsumer, UsageDay, WorkerRow } from '../../../worker/src/api-types.ts';
import { formatDayTime } from './format';
import { domainOf, nameOf, type Reg } from './registry';

/**
 * Why nobody can say that the allowances last: they were never read, or not lately. Null when the reading is a fresh
 * one; only then a page may say 都够用.
 */
export function unreadUsage(usage: CloudflareView['usage'] | undefined, now: Date): string | null {
  if (usage === undefined || usage.fetched_at === null || usage.rows.every((row) => row.percent === null))
    return '还没有读到用量';
  return usage.status === 'ok' ? null : `数据过期，读于 ${formatDayTime(usage.fetched_at, now)}`;
}

/** How many consumers get a colour of their own; the others are one, 其他. */
const NAMED = 6;
export const OTHERS = '其他';

/** What the page adds the requests up by: each app, or each of the owner's groups of apps. */
export type By = 'app' | 'domain';
/** The Workers the registry does not know, when adding up by group. */
export const UNGROUPED = '未登记';

export function consumerName(reg: Reg, consumer: Pick<UsageConsumer, 'app' | 'name'>, by: By = 'app'): string {
  if (by === 'domain') return domainOf(reg, consumer.app)?.name ?? UNGROUPED;
  return consumer.app !== null ? nameOf(reg, consumer.app) : (consumer.name ?? '—');
}

/**
 * An app's requests today, over all its Workers; a Worker the registry does not know stands for itself. By group:
 * a group's, over all its apps' (`entry` is then null).
 */
export interface AppRequests {
  readonly name: string;
  readonly entry: string | null;
  readonly requests: number;
  readonly workers: readonly WorkerRow[];
}

export function requestsBy(reg: Reg, workers: readonly WorkerRow[], by: By = 'app'): AppRequests[] {
  const found = new Map<string, WorkerRow[]>();
  for (const worker of workers) {
    const key = consumerName(reg, { app: worker.entry, name: worker.script }, by);
    found.set(key, [...(found.get(key) ?? []), worker]);
  }
  return [...found]
    .map(([name, rows]) => ({
      name,
      entry: by === 'app' ? (rows[0]?.entry ?? null) : null,
      requests: rows.reduce((sum, row) => sum + row.requests, 0),
      workers: rows.toSorted((a, b) => b.requests - a.requests),
    }))
    .filter((app) => app.requests > 0)
    .toSorted((a, b) => b.requests - a.requests || a.name.localeCompare(b.name));
}

/**
 * The colour of every name on the page: the ones that used the most over the days shown come first, then today's, so an
 * app keeps its colour in both charts.
 */
export function coloursOf(
  reg: Reg,
  days: readonly UsageDay[],
  today: readonly AppRequests[],
  by: By = 'app',
): Map<string, Colour> {
  const totals = new Map<string, number>();
  for (const consumer of days.flatMap((day) => day.top)) {
    const name = consumerName(reg, consumer, by);
    totals.set(name, (totals.get(name) ?? 0) + consumer.value);
  }
  const names = [...totals].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  const all = [...new Set([...names, ...today.map((app) => app.name)])];
  return new Map(all.slice(0, NAMED).map((name, index) => [name, SERIES_ORDER[index] ?? 'neutral']));
}

/** What each name used on a day. */
function amounts(reg: Reg, day: UsageDay, by: By): Map<string, number> {
  const found = new Map<string, number>();
  for (const consumer of day.top) {
    const name = consumerName(reg, consumer, by);
    found.set(name, (found.get(name) ?? 0) + consumer.value);
  }
  return found;
}

/** Each day's use by consumer: a series per coloured name, and the rest of the day as 其他. */
export function seriesByConsumer(
  reg: Reg,
  days: readonly UsageDay[],
  colours: ReadonlyMap<string, Colour>,
  by: By = 'app',
): ColumnSeries[] {
  const byDay = days.map((day) => amounts(reg, day, by));
  const named = [...colours].map(([name, colour]) => ({
    name,
    colour,
    // A day names its largest consumers only: one it does not name is in 其他, not at zero.
    values: days.map((day, index) => (day.used === null ? null : (byDay[index]?.get(name) ?? null))),
  }));
  const shown = named.filter((series) => series.values.some((value) => (value ?? 0) > 0));
  const rest = days.map((day, index) => {
    if (day.used === null) return null;
    return Math.max(0, day.used - shown.reduce((sum, series) => sum + (series.values[index] ?? 0), 0));
  });
  return [...shown, { name: OTHERS, colour: 'neutral', values: rest }];
}

/** One line's days in three series: an ordinary day, one far over its baseline, and one a window explains. */
export function seriesByKind(days: readonly UsageDay[]): ColumnSeries[] {
  const kind = (day: UsageDay): 'plain' | 'high' | 'explained' =>
    day.explained ? 'explained' : day.high && !day.partial ? 'high' : 'plain';
  const values = (wanted: ReturnType<typeof kind>) => days.map((day) => (kind(day) === wanted ? day.used : null));
  const all: ColumnSeries[] = [
    { name: '当天用量', colour: 1, values: values('plain') },
    { name: '偏高', colour: 'warn', values: values('high') },
    { name: '有预期窗口', colour: 'neutral', values: values('explained') },
  ];
  return all.filter((series, index) => index === 0 || series.values.some((value) => value !== null));
}

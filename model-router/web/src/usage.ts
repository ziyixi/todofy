/**
 * The numbers the 模型 page draws, from the Router's buckets. Amounts are millionths of a US dollar and days are UTC,
 * because the budget's month is. Only API estimates are money: subscription calls are counted beside them.
 */
import type { MonthlyBudget, UsageBucket, UsageSummary } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';

export const DAY = 86_400_000;
/** The daily chart shows at least this many days, so the start of a month is not empty. */
const LEAST_DAYS = 28;
/** Complete days "the present speed" averages. */
const PACE_DAYS = 7;
/** Parts a chart tells apart; the rest become 其他. */
const MOST_PARTS = 7;
export const OTHER = '';

export type Split = 'app' | 'model';

function groupBy<T, K>(rows: readonly T[], keyOf: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

export interface Counts {
  /** API estimate. */
  cost: number;
  /** Successful API calls it leaves out; a call that failed before it ran often has no estimate and owes nothing. */
  unpriced: number;
  calls: number;
  succeeded: number;
  failures: number;
  /** Some records hold an unknown number of calls: `calls` is a lower bound. */
  atLeast: boolean;
  subscriptionCalls: number;
  subscriptionValue: number;
  input: number;
  output: number;
  cached: number;
}

export interface Part extends Counts {
  /** Caller or native model; OTHER for the smallest ones together. */
  id: string;
}

export interface Budget {
  key: string;
  cap: number;
  /** What counts toward the limit; undefined when it could not be read. */
  used?: number;
  /** Where it will stand at the end of the month at the present speed. */
  forecast?: number;
}

/** New calls are refused: what counts toward the limit has reached it. */
export function isFull({ used, cap }: Pick<Budget, 'used' | 'cap'>): boolean {
  return used !== undefined && used >= cap;
}

export interface Month {
  now: number;
  /** UTC day starts, the last one today. */
  days: readonly number[];
  daysInMonth: number;
  daysLeft: number;
  total: Counts;
  cap?: number;
  forecast: number;
  callers: readonly Budget[];
  providers: readonly Budget[];
}

/** The UTC month around `now`: its first moment, the next one's, and its days. */
export function monthOf(now: number): { start: number; end: number; length: number } {
  const date = new Date(now);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { start, end, length: Math.round((end - start) / DAY) };
}

/** How many UTC days the page asks for: the whole month so far, and never less than four weeks. */
export function daysToRead(now: number): number {
  return Math.max(LEAST_DAYS, new Date(now).getUTCDate());
}

export const dayOf = (bucket: UsageBucket): number => Math.floor(Date.parse(bucket.time ?? '') / DAY) * DAY;

export function addUp(buckets: readonly UsageBucket[]): Counts {
  const sum = (value: (bucket: UsageBucket) => number | undefined, rows = buckets) =>
    rows.reduce((total, bucket) => total + (value(bucket) ?? 0), 0);
  const api = buckets.filter((bucket) => bucket.billing_kind === 'api');
  const subscription = buckets.filter((bucket) => bucket.billing_kind === 'subscription');
  return {
    cost: sum((bucket) => bucket.estimated_cost_microusd, api),
    unpriced: sum((bucket) => Math.max(0, (bucket.success_count ?? 0) - (bucket.cost_available_count ?? 0)), api),
    calls: sum((bucket) => bucket.request_count),
    succeeded: sum((bucket) => bucket.success_count),
    failures: sum((bucket) => bucket.failure_count),
    atLeast: buckets.some((bucket) => bucket.count_partial === true),
    subscriptionCalls: sum((bucket) => bucket.request_count, subscription),
    subscriptionValue: sum((bucket) => bucket.estimated_cost_microusd, subscription),
    input: sum((bucket) => bucket.input_tokens),
    output: sum((bucket) => bucket.output_tokens),
    cached: sum((bucket) => bucket.cached_input_tokens),
  };
}

const keyOf = (bucket: UsageBucket, split: Split): string => (split === 'app' ? bucket.app : bucket.model) ?? '';

interface Group {
  id: string;
  rows: readonly UsageBucket[];
}

/** The callers or models by `value`, largest first, the smallest ones together under OTHER. */
function groupsOf(buckets: readonly UsageBucket[], split: Split, value: (counts: Counts) => number): Group[] {
  const groups = [...groupBy(buckets, (bucket) => keyOf(bucket, split))]
    .map(([id, rows]) => ({ id, rows, counts: addUp(rows) }))
    .sort((a, b) => value(b.counts) - value(a.counts) || b.counts.calls - a.counts.calls);
  if (groups.length <= MOST_PARTS) return groups;
  const alone = groups.slice(0, MOST_PARTS - 1);
  return [...alone, { id: OTHER, rows: groups.slice(alone.length).flatMap((group) => group.rows) }];
}

const costOf = (counts: Counts): number => counts.cost;

export function partsOf(buckets: readonly UsageBucket[], split: Split, value = costOf): Part[] {
  return groupsOf(buckets, split, value).map(({ id, rows }) => ({ id, ...addUp(rows) }));
}

export interface Series {
  id: string;
  /** One value per day or hour; null where the Router recorded nothing at all. */
  values: (number | null)[];
}

/** One series per part over the times that begin `at`. `value` is what is added up. */
export function seriesOf(
  buckets: readonly UsageBucket[],
  options: { at: readonly number[]; split: Split; value?: (counts: Counts) => number },
): Series[] {
  const { at, split, value = costOf } = options;
  const slot = (bucket: UsageBucket) => at.findLastIndex((start) => start <= Date.parse(bucket.time ?? ''));
  const recorded = new Set(buckets.map(slot));
  return groupsOf(buckets, split, value)
    .filter(({ rows }) => value(addUp(rows)) > 0)
    .map(({ id, rows }) => {
      const slots = groupBy(rows, slot);
      return { id, values: at.map((_, index) => (recorded.has(index) ? value(addUp(slots.get(index) ?? [])) : null)) };
    });
}

/** API estimate per complete day over the last PACE_DAYS. */
function pace(buckets: readonly UsageBucket[], today: number): number {
  const recent = buckets.filter((bucket) => dayOf(bucket) >= today - PACE_DAYS * DAY && dayOf(bucket) < today);
  return addUp(recent).cost / PACE_DAYS;
}

export function monthFrom(usage: UsageSummary, now: number): Month {
  const buckets = usage.buckets ?? [];
  const today = Math.floor(now / DAY) * DAY;
  const { end, length } = monthOf(now);
  const count = daysToRead(now);
  const days = Array.from({ length: count }, (_, index) => today - (count - 1 - index) * DAY);
  const left = (end - now) / DAY;
  const total = addUp(monthBuckets(buckets, now));
  const budgets = (rows: readonly MonthlyBudget[] | undefined, own: (key: string) => readonly UsageBucket[]) =>
    (rows ?? []).map(({ key = '', cap_microusd: cap = 0, estimated_cost_microusd: used }) => ({
      key,
      cap,
      ...(used === undefined ? {} : { used, forecast: used + pace(own(key), today) * left }),
    }));
  return {
    now,
    days,
    daysInMonth: length,
    daysLeft: Math.ceil(left),
    total,
    ...(usage.total_cap_microusd === undefined ? {} : { cap: usage.total_cap_microusd }),
    forecast: total.cost + pace(buckets, today) * left,
    callers: budgets(usage.caller_budgets, (key) => buckets.filter((bucket) => bucket.app === key)),
    providers: budgets(usage.provider_budgets, (key) =>
      buckets.filter((bucket) => bucket.provider === (key === 'gemini' ? 'google' : key)),
    ),
  };
}

/** The buckets of the UTC month around `now`: what the budget covers. */
export function monthBuckets(buckets: readonly UsageBucket[], now: number): UsageBucket[] {
  const { start } = monthOf(now);
  return buckets.filter((bucket) => dayOf(bucket) >= start);
}

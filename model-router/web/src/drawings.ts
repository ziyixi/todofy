/** The 模型 page's numbers as charts. Every mark opens its thing (opened.ts), so a chart needs nothing from the page. */
import {
  bars,
  clock,
  columns,
  count,
  ring,
  seriesColour,
  timeline,
  type Colour,
  type Drawing,
  type Share,
} from '@ziyixi/ui-charts';
import type {
  CallSpeed,
  FailureCount,
  FeatureUsage,
  UsageBucket,
} from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import { dollars, modelErrorExplanation, percent, seconds, stateLabel } from './format';
import { CALLERS, callerLabel, featureLabel, modelShortName, providerName } from './names';
import { openThing } from './opened';
import {
  isFull,
  monthBuckets,
  OTHER,
  partsOf,
  seriesOf,
  type Budget,
  type Counts,
  type Month,
  type Split,
} from './usage';

const HOUR = 3_600_000;

/** How a page names and colours a caller or a model everywhere on it. */
export interface Naming {
  nameOf: (split: Split, id: string) => string;
  colourOf: (split: Split, id: string) => Colour;
}

/** What the page read, and its naming. */
export interface View extends Naming {
  month: Month;
  buckets: readonly UsageBucket[];
  speeds: readonly CallSpeed[];
  models: readonly Model[];
}

export function namingOf(buckets: readonly UsageBucket[], models: readonly Model[]): Naming {
  const order = {
    app: [...new Set([...CALLERS, ...partsOf(buckets, 'app').map((part) => part.id)])],
    model: partsOf(buckets, 'model').map((part) => part.id),
  };
  return {
    nameOf: (split, id) => {
      if (id === OTHER) return '其他';
      return split === 'app' ? callerLabel(id) : modelShortName(id, models);
    },
    colourOf: (split, id) => {
      const place = order[split].indexOf(id);
      return place < 0 || id === OTHER ? 'neutral' : seriesColour(place);
    },
  };
}

export function viewOf(month: Month, read: Pick<View, 'buckets' | 'speeds' | 'models'>): View {
  return { ...read, month, ...namingOf(read.buckets, read.models) };
}

/** 12/21 of a UTC day. */
export function dayName(day: number): string {
  const date = new Date(day);
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
}

/** 2026-12-21 of a UTC day, as the address names it. */
export function dayId(day: number): string {
  return new Date(day).toISOString().slice(0, 10);
}

export function calls(counts: Pick<Counts, 'calls' | 'atLeast'>): string {
  return `${counts.atLeast ? '至少 ' : ''}${count(counts.calls)} 次`;
}

/** The quieter words beside an amount; a word first, so the two numbers do not read as one. */
const callsBeside = (counts: Counts): string => `调用 ${calls(counts)}`;

/** A budget's bar: how much of the limit is used, and where it will stand when the month ends. */
function budgetBar({ cap, used, forecast }: Budget): Pick<Share, 'fill' | 'forecast' | 'rows'> {
  if (used === undefined || cap <= 0) return { fill: 0, rows: [{ name: '上限', value: dollars(cap) }] };
  return {
    fill: used / cap,
    ...(forecast ? { forecast: forecast / cap } : {}),
    rows: [
      { name: '计入上限', value: `${dollars(used)} / ${dollars(cap)}` },
      ...(forecast ? [{ name: '月底约', value: dollars(forecast) }] : []),
    ],
  };
}

/**
 * The words beside a caller's amount: its limit, or how much of the month's cost counts toward it when that is another
 * amount (a limit can start to count in the middle of a month), which is what the bar then shows.
 */
function limitText({ cap, used }: Budget, cost: number): string {
  if (used === undefined || dollars(used) === dollars(cost)) return `上限 ${dollars(cap)}`;
  return `计入 ${dollars(used)} / ${dollars(cap)}`;
}

function moneyText(counts: Counts): string {
  return counts.cost === 0 && counts.subscriptionCalls > 0 ? '订阅' : dollars(counts.cost);
}

const NOTHING: Counts = {
  cost: 0,
  unpriced: 0,
  calls: 0,
  succeeded: 0,
  failures: 0,
  atLeast: false,
  subscriptionCalls: 0,
  subscriptionValue: 0,
  input: 0,
  output: 0,
  cached: 0,
};

/** This month's spend, one row per caller or model; a caller's bar is its own limit. */
function spendShares(view: View, split: Split): Share[] {
  const parts = partsOf(monthBuckets(view.buckets, view.month.now), split);
  const budgets = new Map(split === 'app' ? view.month.callers.map((budget) => [budget.key, budget]) : []);
  const idle = [...budgets.keys()].filter((key) => parts.every((part) => part.id !== key));
  return [...parts, ...idle.map((id) => ({ id, ...NOTHING }))].map((part) => {
    const budget = budgets.get(part.id);
    const bar = budget ? budgetBar(budget) : { fill: part.cost / (view.month.total.cost || 1) };
    return {
      name: view.nameOf(split, part.id),
      value: part.cost,
      text: moneyText(part),
      sub: budget ? limitText(budget, part.cost) : callsBeside(part),
      colour: view.colourOf(split, part.id),
      ...bar,
      rows: [
        ...(budget ? [{ name: '调用', value: calls(part) }] : []),
        ...(part.failures ? [{ name: '失败', value: `${count(part.failures)} 次` }] : []),
        ...(bar.rows ?? []),
      ],
      ...(part.id === OTHER ? {} : { pick: () => openThing(split, part.id) }),
    };
  });
}

export function spendRing(view: View, split: Split): Drawing {
  const { total, cap, forecast } = view.month;
  return ring({
    label: `本月费用${split === 'app' ? '按应用' : '按模型'}`,
    parts: spendShares(view, split),
    centre: {
      value: dollars(total.cost),
      lines: [...(cap === undefined ? [] : [`上限 ${dollars(cap)}`]), `月底约 ${dollars(forecast)}`],
    },
  });
}

interface Daily {
  label: string;
  split: Split;
  /** Money unless it is `calls`. */
  measure?: 'cost' | 'calls';
  height?: number;
  reference?: { value: number; name: string };
}

interface Slots {
  at: readonly number[];
  names: readonly string[];
  pick?: (index: number) => void;
}

function stacked(view: View, buckets: readonly UsageBucket[], options: Daily, slots: Slots): Drawing {
  const { label, split, measure = 'cost', height = 190, reference } = options;
  const { at, names, pick } = slots;
  const value = (counts: Counts) => (measure === 'calls' ? counts.calls : counts.cost);
  const series = seriesOf(buckets, { at, split, value }).map(({ id, values }) => ({
    name: view.nameOf(split, id),
    colour: view.colourOf(split, id),
    values,
  }));
  return columns({
    label,
    at: names,
    height,
    every: 3,
    format: measure === 'calls' ? count : dollars,
    series: series.length ? series : [{ name: '', values: at.map(() => null) }],
    ...(pick === undefined ? {} : { pick }),
    ...(reference === undefined ? {} : { reference }),
  });
}

/** Columns by UTC day; a day opens. */
export function daily(view: View, buckets: readonly UsageBucket[], options: Daily): Drawing {
  const { days } = view.month;
  return stacked(view, buckets, options, {
    at: days,
    names: days.map(dayName),
    pick: (index) => openThing('day', dayId(days[index] ?? 0)),
  });
}

/** One UTC day's columns by the hour, named in the reader's clock. */
export function hourly(view: View, buckets: readonly UsageBucket[], options: Daily & { day: number }): Drawing {
  const at = Array.from({ length: 24 }, (_, index) => options.day + index * HOUR);
  return stacked(view, buckets, options, { at, names: at.map(clock) });
}

/** The home page's columns: a limit line at what each day may cost for the month to stay within its total. */
export function dailySpend(view: View, split: Split): Drawing {
  const { cap, daysInMonth } = view.month;
  const each = cap === undefined ? undefined : cap / daysInMonth;
  return daily(view, view.buckets, {
    label: '每天的费用',
    split,
    height: 238,
    ...(each === undefined ? {} : { reference: { value: each, name: `每天 ${dollars(each)}` } }),
  });
}

/** Failing this often shows in the bar's colour. */
const OFTEN = 0.05;
const MOSTLY = 0.25;

function speedColour({ request_count: all = 0, failure_count: failed = 0 }: CallSpeed): Colour {
  const share = all ? failed / all : 0;
  if (share >= MOSTLY) return 'danger';
  return share >= OFTEN ? 'warn' : 1;
}

/** How long a caller's calls take and how many failed; a caller that only runs batches has no speed. */
export function speedBars(view: View): Drawing {
  const rows = [...view.speeds].sort((a, b) => (b.median_ms ?? -1) - (a.median_ms ?? -1));
  return bars({
    label: '每个应用的快慢和失败',
    parts: rows.map((speed) => {
      const { app = '', request_count: all = 0, failure_count: failed = 0, batch_count: batch = 0 } = speed;
      return {
        name: view.nameOf('app', app),
        value: speed.median_ms ?? 0,
        text: speed.median_ms === undefined ? (batch ? '批量' : '没有成功的') : seconds(speed.median_ms),
        sub: `失败 ${count(failed)}`,
        colour: speedColour(speed),
        rows: [
          { name: '调用', value: `${count(all)} 次` },
          ...(batch ? [{ name: '其中批量', value: `${count(batch)} 次` }] : []),
          ...(speed.slow_ms === undefined ? [] : [{ name: '95% 在此之内', value: seconds(speed.slow_ms) }]),
          { name: '失败率', value: percent(all ? failed / all : 0) },
        ],
        pick: () => openThing('speed', app),
      };
    }),
  });
}

/** The middle call of each day, and the slowest of the ordinary ones, in seconds. */
export function speedLines(view: View, speeds: readonly CallSpeed[]): Drawing {
  const { days } = view.month;
  const at = new Map(speeds.map((speed) => [Date.parse(speed.time ?? ''), speed]));
  const values = (key: 'median_ms' | 'slow_ms') => days.map((day) => at.get(day)?.[key] ?? null);
  return timeline({
    label: '每天的用时',
    from: days[0] ?? 0,
    to: days.at(-1) ?? 0,
    tick: dayName,
    lines: {
      at: days,
      height: 180,
      format: seconds,
      series: [
        { name: '一半在此之内', values: values('median_ms'), colour: 1, area: true },
        { name: '95% 在此之内', values: values('slow_ms'), colour: 7 },
      ],
      pick: (index) => openThing('day', dayId(days[index] ?? 0)),
    },
  });
}

/** What was used of one caller's or model's calls, or of one day's, by the other side of the split. */
export function shareBars(view: View, buckets: readonly UsageBucket[], split: Split, label: string): Drawing {
  const parts = partsOf(buckets, split);
  const total = parts.reduce((sum, part) => sum + part.cost, 0);
  return bars({
    label,
    dots: true,
    parts: parts.map((part) => ({
      name: view.nameOf(split, part.id),
      value: part.cost,
      text: moneyText(part),
      sub: callsBeside(part),
      fill: part.cost / (total || 1),
      colour: view.colourOf(split, part.id),
      ...(part.id === OTHER ? {} : { pick: () => openThing(split, part.id) }),
    })),
  });
}

export function callBars(view: View): Drawing {
  const parts = partsOf(monthBuckets(view.buckets, view.month.now), 'app', (counts) => counts.calls);
  return bars({
    label: '本月谁调用得多',
    dots: true,
    columns: 2,
    parts: parts.map((part) => ({
      name: view.nameOf('app', part.id),
      value: part.calls,
      text: calls(part),
      sub: `失败 ${count(part.failures)}`,
      colour: view.colourOf('app', part.id),
      ...(part.id === OTHER ? {} : { pick: () => openThing('app', part.id) }),
    })),
  });
}

/** What each limit has left, the ones that are used up first. */
export function budgetBars(view: View, kind: 'callers' | 'providers'): Drawing {
  const budgets = view.month[kind];
  return bars({
    label: kind === 'callers' ? '每个应用的上限' : '每个供应商的上限',
    columns: 2,
    parts: [...budgets.filter(isFull), ...budgets.filter((budget) => !isFull(budget))].map((budget) => ({
      name: kind === 'callers' ? view.nameOf('app', budget.key) : providerName(budget.key),
      value: budget.used ?? 0,
      text: budget.used === undefined ? '没读到' : dollars(budget.used),
      sub: `${isFull(budget) ? '到上限' : '上限'} ${dollars(budget.cap)}`,
      ...(isFull(budget) ? { colour: 'danger' as const } : {}),
      ...budgetBar(budget),
      ...(kind === 'callers' ? { pick: () => openThing('app', budget.key) } : {}),
    })),
  });
}

/** Why calls failed, in words. */
export function failureName(reason: string): string {
  const state = reason.toLowerCase();
  const known = modelErrorExplanation(reason)?.replace(/[。；，（].*$/u, '');
  return known ?? (stateLabel(state) === state ? reason : stateLabel(state));
}

/** What the calls were for: by cost, or by number when nothing in them has a price. */
export function featureBars(features: readonly FeatureUsage[]): Drawing {
  const priced = features.some(({ estimated_cost_microusd: cost = 0 }) => cost > 0);
  return bars({
    label: '用来做什么',
    parts: features.map((each) => {
      const {
        feature = '',
        request_count: all = 0,
        failure_count: failed = 0,
        estimated_cost_microusd: cost = 0,
      } = each;
      return {
        name: featureLabel(feature),
        value: priced ? cost : all,
        text: priced ? dollars(cost) : `${count(all)} 次`,
        sub: priced ? `${count(all)} 次，失败 ${count(failed)}` : `失败 ${count(failed)}`,
      };
    }),
  });
}

export function failureBars(failures: readonly FailureCount[]): Drawing {
  return bars({
    label: '为什么失败',
    parts: failures.map(({ reason = '', failure_count: failed = 0 }) => ({
      name: failureName(reason),
      value: failed,
      text: `${count(failed)} 次`,
      colour: 'danger',
    })),
  });
}

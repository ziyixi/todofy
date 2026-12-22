/**
 * The 请求 page's numbers: which calls the chosen time and filters leave, by day or by hour, and each record as one line.
 * Days are the browser's, so a column, the list under it and the time beside a row are the same day.
 */
import {
  bars,
  clock,
  count,
  DAY,
  dayGroups,
  dayWords,
  history,
  HOUR,
  rangeSpan,
  type ColumnSeries,
  type Drawing,
  type HistoryBins,
  type LegendItem,
  type ReadyRange,
  type RecordGroup,
  type RecordRow,
  type Span,
  type State,
} from '@ziyixi/ui-charts';
import type { CallSpeed, RequestRecord, UsageBucket } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { Usage } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import { failureName, type Naming } from './drawings';
import { dollars, seconds } from './format';
import { callerLabel, featureLabel } from './names';
import { addUp, seriesOf, type Counts, type Split } from './usage';

/** Metadata is kept this long; what was read and written, a week. */
export const KEPT_DAYS = 90;
/** The Router answers a range of at most this long with reasons, uses and, within a day, hours. */
const EXPLAINED = 31 * DAY;

export const RANGES: readonly ReadyRange[] = [
  { value: '24h', name: '24 小时' },
  { value: '7d', name: '7 天' },
  { value: '30d', name: '30 天' },
  { value: `${String(KEPT_DAYS)}d`, name: `${String(KEPT_DAYS)} 天` },
];

/** How a call ended, as the filter tells them apart; empty for all of them. */
export type Outcome = '' | 'succeeded' | 'unsuccessful' | 'running';

/** Which calls the page is asked for; its address carries it. */
export interface Choice {
  /** The time, as its text (`7d`, `2026-12-01_2026-12-07`). */
  range: string;
  app: string;
  model: string;
  state: Outcome;
}

export interface RequestFilters extends Choice {
  /** When the page was read last: what the ready ranges are counted from. */
  now: number;
}

const FIRST: Choice = { range: '7d', app: '', model: '', state: '' };

export function defaultFilters(now: number): RequestFilters {
  return { ...FIRST, now };
}

/** The choice an address's query makes; what it leaves out, or says wrongly, is as the page begins. */
export function readChoice(query: string): Choice {
  const asked = new URLSearchParams(query);
  const range = asked.get('range') ?? '';
  const [from, to] = rangeSpan(range, 0) ?? [0, 0];
  return {
    range: from < to ? range : FIRST.range,
    app: asked.get('app') ?? '',
    model: asked.get('model') ?? '',
    state: OUTCOMES.find(({ state }) => state === asked.get('state'))?.state ?? '',
  };
}

/** The page's address with a choice, and with the request that is open over it. */
export function requestsAddress(choice: Choice, name = 'requests'): string {
  const chosen = (['range', 'app', 'model', 'state'] as const).filter((key) => choice[key] !== FIRST[key]);
  const query = new URLSearchParams(chosen.map((key) => [key, choice[key]])).toString();
  return `#/${name}${query && `?${query}`}`;
}

const kept = (now: number): Span => rangeSpan(`${String(KEPT_DAYS)}d`, now) ?? [now - KEPT_DAYS * DAY, now];

export const timeOf = ({ range, now }: RequestFilters): Span => rangeSpan(range, now) ?? kept(now);

/** Whether the time is read by the hour: the daily buckets do not cut it. */
export const isShort = ([from, to]: Span): boolean => to - from <= DAY;

/** The part of the time that is explained: its last month when it is longer. */
export const explained = ([from, to]: Span): Span => [Math.max(from, to - EXPLAINED), to];

const at = (bucket: UsageBucket): number => Date.parse(bucket.time ?? '');

/** The buckets of the chosen caller and model, whatever the time. */
export function chosen(buckets: readonly UsageBucket[], { app, model }: RequestFilters): UsageBucket[] {
  return buckets.filter((bucket) => (!app || bucket.app === app) && (!model || bucket.model === model));
}

export function within(buckets: readonly UsageBucket[], [from, to]: Span): UsageBucket[] {
  return buckets.filter((bucket) => at(bucket) >= from && at(bucket) < to);
}

/** How many of the calls ended the chosen way. */
export function ended(counts: Counts, state: Outcome): number {
  if (state === 'succeeded') return counts.succeeded;
  if (state === 'unsuccessful') return counts.failures;
  if (state === 'running') return Math.max(0, counts.calls - counts.succeeded - counts.failures);
  return counts.calls;
}

/** What the columns are split by: the caller, the model, or how the calls ended. */
export type Cut = Split | 'state';

const OUTCOMES = [
  { name: '成功', state: 'succeeded', colour: 'ok' },
  { name: '没有成功', state: 'unsuccessful', colour: 'danger' },
  { name: '还在进行', state: 'running', colour: 'neutral' },
] as const;

function seriesBy(
  cut: Cut,
  buckets: readonly UsageBucket[],
  starts: readonly number[],
  naming: Naming,
  state: Outcome,
) {
  const drawn = (split: Split, value: (counts: Counts) => number) =>
    seriesOf(buckets, { at: starts, split, value }).map(({ id, values }) => ({
      name: naming.nameOf(split, id),
      colour: naming.colourOf(split, id),
      values,
    }));
  if (cut !== 'state') return drawn(cut, (counts) => ended(counts, state));
  // All callers together, once for each way to end.
  return OUTCOMES.filter((outcome) => state === '' || outcome.state === state).flatMap(
    ({ name, state: way, colour }) => {
      const parts = drawn('app', (counts) => ended(counts, way));
      if (!parts.length) return [];
      const values = starts.map((_, index) => parts.reduce((sum, part) => sum + (part.values[index] ?? 0), 0));
      return [{ name, colour, values }];
    },
  );
}

export interface Calls {
  /** The buckets of ninety days, and of the chosen time's hours when it is short. */
  days: readonly UsageBucket[];
  hours?: readonly UsageBucket[];
  /** Each caller's last week, which a call is measured by. */
  speeds: readonly CallSpeed[];
  filters: RequestFilters;
  naming: Naming;
  cut: Cut;
}

function bins(
  { filters, naming, cut }: Calls,
  buckets: readonly UsageBucket[],
  starts: number[],
  to: number,
): HistoryBins {
  const series: ColumnSeries[] = seriesBy(cut, chosen(buckets, filters), starts, naming, filters.state);
  return { at: starts, to, series: series.length ? series : [{ name: '调用', values: starts.map(() => null) }] };
}

/** The ninety days as columns. */
function dailyBins(calls: Calls): HistoryBins {
  const { now } = calls.filters;
  const starts = Array.from({ length: KEPT_DAYS }, (_, index) => rangeSpan(`${KEPT_DAYS - index}d`, now)?.[0] ?? 0);
  return bins(calls, calls.days, starts, kept(now)[1]);
}

/** The chosen time by the hour, once it is read; undefined for a longer one. */
function hourlyBins(calls: Calls): HistoryBins | undefined {
  const [from, to] = timeOf(calls.filters);
  if (!isShort([from, to]) || calls.hours === undefined) return undefined;
  const hours = Array.from({ length: Math.ceil((to - from) / HOUR) }, (_, index) => from + index * HOUR);
  return bins(calls, calls.hours, hours, to);
}

const isMidnight = (ms: number): boolean => new Date(ms).setHours(0, 0, 0, 0) === ms;

/** The buckets of the chosen time; undefined while only its hours could tell and they are not read. */
export function shownBuckets(calls: Calls): UsageBucket[] | undefined {
  const time = timeOf(calls.filters);
  const byDay = !isShort(time) || time.every(isMidnight);
  const read = byDay ? calls.days : calls.hours;
  return read && within(chosen(read, calls.filters), time);
}

/** Ninety days of calls, and the chosen time over them. */
export function callHistory(calls: Calls, onWindow: (window: Span) => void): Drawing {
  const detail = hourlyBins(calls);
  return history({
    label: '有过多少次调用',
    ...dailyBins(calls),
    window: timeOf(calls.filters),
    onWindow,
    cut: true,
    ...(detail === undefined ? {} : { detail }),
  });
}

/** The names and colours of the parts the drawn columns have in the chosen time. */
export function callLegend(calls: Calls): LegendItem[] {
  const [from, to] = timeOf(calls.filters);
  const { at, series } = hourlyBins(calls) ?? dailyBins(calls);
  const shown = at.map((start) => start >= from && start < to);
  return series
    .filter(({ values }) => values.some((value, index) => value && shown[index]))
    .map(({ name, colour = 'neutral' }) => ({ name, colour }));
}

const STATES: Readonly<Record<string, State>> = {
  succeeded: 'ok',
  failed: 'danger',
  cancelled: 'warn',
  interrupted: 'warn',
};

/** An hour of a private caller's calls from before such records were counted; the last ones go on 2027-03-22. */
const isUncounted = ({ call_count: many, generation }: RequestRecord): boolean =>
  many === undefined && generation?.name?.startsWith('requests/private-rollup-') === true;

/** An hour of a private caller's calls, or a batch, is one record with many calls. */
export function manyWords(record: RequestRecord): string {
  const { call_count: many = 1, failed_call_count: failed = 0 } = record;
  if (record.batch)
    return `一批 ${count(many)} 次${failed > 0 && failed < many ? `，其中 ${count(failed)} 次没有成功` : ''}`;
  if (isUncounted(record)) return '这一小时，没记次数';
  return many > 1 ? `这一小时 ${count(many)} 次` : '';
}

/** What it was for, how many calls it holds, and why it ended without a result. */
function wordsOf(record: RequestRecord): string {
  const { feature, state = '', generation } = record;
  const over = state === 'succeeded' ? '' : failureName(generation?.error?.reason ?? state);
  return [feature ? featureLabel(feature) : '', manyWords(record), over].filter(Boolean).join('，');
}

/** Its price in a column: what it cost, or what paid for it instead. */
export function priceOf(usage: Usage | undefined): string {
  if (usage?.billing_kind === 'subscription') return '订阅';
  if (usage?.billing_kind === 'platform_quota') return '配额';
  return usage?.estimated_cost_microusd === undefined ? '' : dollars(usage.estimated_cost_microusd);
}

/** The time of one call: a batch waits its turn for hours, and an hourly record only holds one of its calls' times. */
export const timed = (record: RequestRecord): number | undefined =>
  record.batch || isUncounted(record) || (record.call_count ?? 1) > 1 ? undefined : record.duration_ms || undefined;

/** `slow`: what 95% of the caller's calls stay within, by caller. */
function rowOf(record: RequestRecord, { naming, filters }: Calls, slow: ReadonlyMap<string, number>): RecordRow {
  const { generation, state = '' } = record;
  const time = timed(record);
  const usual = slow.get(record.app ?? '');
  const words = wordsOf(record);
  return {
    id: generation?.name ?? '',
    time: clock(Date.parse(record.started_at ?? '')),
    state: STATES[state] ?? 'idle',
    name: callerLabel(record.app),
    ...(words ? { text: words } : {}),
    kind: naming.nameOf('model', generation?.model ?? ''),
    ...(time === undefined || usual === undefined ? {} : { size: time / usual }),
    figures: [time === undefined ? '' : seconds(time), priceOf(generation?.usage)],
    href: requestsAddress(filters, generation?.name),
  };
}

/** The records under their days, each day with how many calls it had in all, read or not. */
export function recordGroups(
  records: readonly RequestRecord[],
  shown: readonly UsageBucket[],
  calls: Calls,
): readonly RecordGroup[] {
  const { filters, speeds } = calls;
  const slow = new Map(speeds.flatMap(({ app = '', slow_ms: ms }) => (ms ? [[app, ms] as const] : [])));
  const started = (record: RequestRecord) => Date.parse(record.started_at ?? '');
  const note = ([first]: readonly RequestRecord[]) => {
    const day = first === undefined ? '' : dayWords(started(first));
    const all = ended(addUp(shown.filter((bucket) => dayWords(at(bucket)) === day)), filters.state);
    return all ? `${count(all)} 次` : '';
  };
  return dayGroups(records, started, (record) => rowOf(record, calls, slow), note);
}

/** One call beside its caller's last week; nothing to compare for a batch or an hour of calls. */
export function speedBars(record: RequestRecord, speed: CallSpeed | undefined): Drawing | null {
  const time = timed(record);
  if (time === undefined) return null;
  const { median_ms: half, slow_ms: slow } = speed ?? {};
  return bars({
    label: '用了多久',
    parts: [
      { name: '这一次', value: time, text: seconds(time), colour: slow !== undefined && time > slow ? 'warn' : 1 },
      ...(half === undefined
        ? []
        : [{ name: '最近 7 天，一半不超过', value: half, text: seconds(half), colour: 'neutral' as const }]),
      ...(slow === undefined
        ? []
        : [{ name: '最近 7 天，95% 不超过', value: slow, text: seconds(slow), colour: 'neutral' as const }]),
    ],
  });
}

/** What went in, the part the cache answered apart, and what came out. */
export function tokenBars(usage: Usage | undefined): Drawing | null {
  if (!usage?.available) return null;
  const { input_tokens: read = 0, output_tokens: written = 0, cached_input_tokens: cached = 0 } = usage;
  const part = (name: string, value: number, colour: 1 | 3 | 4) => ({ name, value, text: count(value), colour });
  return bars({
    label: '用了多少 token',
    parts: [
      part('读入', Math.max(0, read - cached), 1),
      ...(cached ? [part('读入，命中缓存', cached, 4)] : []),
      part('写出', written, 3),
    ],
  });
}

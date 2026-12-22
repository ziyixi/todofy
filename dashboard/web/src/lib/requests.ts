/**
 * The trace store's answers (GetRequestCounts, ListRequests, GetRequestWork) as 请求追踪 shows them: what the address asks
 * for, the counts by the browser's days, names in the page's words, and where the time of one piece of work went. Plain
 * values, no drawing.
 */
import { DAY, HOUR, rangeSpan, type HistoryBins, type Span as TimeSpan } from '@ziyixi/ui-charts';
import type {
  CountRequestsResponse,
  DurationBand,
  Request,
  RequestSelector,
  Span,
  Step,
} from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import type { RequestsRoute } from '../router';
import { formatDuration } from './format';
import { entryOf, type Reg } from './registry';

/** The time the page starts with. */
export const FIRST_RANGE = '24h';
/** An older day is brought back from the store's archive first, which takes a few seconds. */
const AT_HAND_MS = 14 * DAY;

/** What the page asks the store for. */
export interface Asked {
  readonly selector: RequestSelector;
  /** The time it reads; null for all that is kept. */
  readonly span: TimeSpan | null;
  /** The time is still running. */
  readonly live: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** `now` may be the start of the present hour: the answer changes with the hour alone. */
export function askedOf({ time = FIRST_RANGE, service, doing, state, took: band }: RequestsRoute, now: number): Asked {
  const span = rangeSpan(time, now);
  const live = span === null || span[1] > now;
  const selector: RequestSelector = {
    ...(span === null ? {} : { start_time: iso(span[0]) }),
    ...(span === null || live ? {} : { end_time: iso(span[1]) }),
    ...(service === undefined ? {} : { service }),
    ...(doing === undefined ? {} : { operation: doing }),
    ...(state === undefined ? {} : { failed_only: true }),
    ...(band === undefined ? {} : { duration: band as DurationBand }),
  };
  return { selector, span, live };
}

/** The list has reached, or starts at, what is only in the archive. */
export const isArchived = (ms: number, now: number): boolean => ms < now - AT_HAND_MS;

// ---- counts ---------------------------------------------------------------------------------------------------

export interface Tally {
  readonly requests: number;
  readonly failed: number;
}

/** The hours of an answer: where each begins, and what it holds. */
function hoursOf(counts: CountRequestsResponse): (Tally & { readonly start: number })[] {
  const first = Date.parse(counts.hours_start_time);
  return counts.hourly_counts.map((requests, index) => ({
    start: first + index * HOUR,
    requests,
    failed: counts.hourly_failed_counts[index] ?? 0,
  }));
}

const dayStart = (ms: number, days = 0): number => {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
};
const within = (span: TimeSpan | null, ms: number): boolean => span === null || (ms >= span[0] && ms < span[1]);

const series = (tallies: readonly Tally[]): HistoryBins['series'] => [
  { name: '成功', values: tallies.map(({ requests, failed }) => requests - failed), colour: 1 },
  { name: '失败', values: tallies.map(({ failed }) => failed), colour: 'danger' },
];

function sum(tallies: readonly Tally[]): Tally {
  return tallies.reduce(
    (all, { requests, failed }) => ({ requests: all.requests + requests, failed: all.failed + failed }),
    {
      requests: 0,
      failed: 0,
    },
  );
}

/** What the asked time holds. */
export const totalOf = (counts: CountRequestsResponse, span: TimeSpan | null): Tally =>
  sum(hoursOf(counts).filter(({ start }) => within(span, start)));

/** Every day of the asked time that has any, by where it begins. */
export function tallyByDay(counts: CountRequestsResponse, span: TimeSpan | null): ReadonlyMap<number, Tally> {
  const days = new Map<number, Tally>();
  for (const hour of hoursOf(counts)) {
    if (hour.requests === 0 || !within(span, hour.start)) continue;
    const day = dayStart(hour.start);
    days.set(day, sum([days.get(day) ?? { requests: 0, failed: 0 }, hour]));
  }
  return days;
}

/** The time a chart shows at least, however new the store is. */
const LEAST_DAYS = 14;

/** Everything kept by the browser's days; two weeks at least, so a new store is not one wide column. */
export function dayBins(counts: CountRequestsResponse, now: number): HistoryBins {
  const days = tallyByDay(counts, null);
  const from = Math.min(dayStart(Date.parse(counts.hours_start_time)), dayStart(now, 1 - LEAST_DAYS));
  const at: number[] = [];
  for (let day = from; day <= now; day = dayStart(day, 1)) at.push(day);
  return { at, to: dayStart(now, 1), series: series(at.map((day) => days.get(day) ?? { requests: 0, failed: 0 })) };
}

/** The hours of a time as short as a week; null for a longer one. */
export function hourBins(counts: CountRequestsResponse, span: TimeSpan | null): HistoryBins | null {
  if (span === null || span[1] - span[0] > 7 * DAY + HOUR) return null;
  const known = new Map(hoursOf(counts).map((hour) => [hour.start, hour]));
  const at: number[] = [];
  for (let hour = span[0]; hour < span[1]; hour += HOUR) at.push(hour);
  return { at, to: span[1], series: series(at.map((hour) => known.get(hour) ?? { requests: 0, failed: 0 })) };
}

/** How long a request took: the most of it, under its column, and as a whole. */
export const BAND_WORDS: Readonly<Record<DurationBand, { readonly short: string; readonly whole: string }>> = {
  under_10_ms: { short: '10ms', whole: '10 毫秒以内' },
  under_100_ms: { short: '0.1 秒', whole: '10 到 100 毫秒' },
  under_1_s: { short: '1 秒', whole: '0.1 到 1 秒' },
  under_10_s: { short: '10 秒', whole: '1 到 10 秒' },
  under_1_min: { short: '1 分', whole: '10 秒到 1 分钟' },
  from_1_min: { short: '更久', whole: '1 分钟以上' },
};

/** The conditions beside the time, in words; empty without any. */
export function conditionWords(reg: Reg, { service, doing, state, took: band }: RequestsRoute): string {
  return [
    ...(service === undefined ? [] : [serviceName(reg, service)]),
    ...(doing === undefined ? [] : [requestName({ name: doing, step: doing.includes('.') })]),
    ...(state === undefined ? [] : ['失败的']),
    ...(band === undefined ? [] : [BAND_WORDS[band as DurationBand].whole]),
  ].join('，');
}

/** A duration as short as it can be read: 26 毫秒, 2.44 秒, 3 分钟. */
export function took(ms: number): string {
  if (ms <= 0) return '0';
  if (ms < 1) return '不到 1 毫秒';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  if (ms >= 60_000) return formatDuration(ms);
  return `${Number((ms / 1000).toFixed(ms < 10_000 ? 2 : 1))} 秒`;
}

// ---- names ----------------------------------------------------------------------------------------------------

/** A service by its app's name; a second Worker of an app also by its own. */
export function serviceName(reg: Reg, service: string): string {
  const worker = reg.workers.find(({ script }) => script === service);
  const entry = entryOf(reg, worker?.entry ?? service);
  if (entry === undefined) return service;
  return entry.id === service || entry.scripts[0] === service ? entry.name : `${entry.name}（${service}）`;
}

const PROVIDERS: Readonly<Record<string, string>> = {
  anthropic: 'Claude',
  openai: 'OpenAI',
  'google-ai': 'Gemini',
  gmail: 'Gmail',
  dropbox: 'Dropbox',
  'cloudflare-api': 'Cloudflare',
};
export const providerName = (target: string): string => PROVIDERS[target] ?? target;

/** What the platform calls a run without a named step. */
const RUNS: Readonly<Record<string, string>> = {
  fetch: '一次访问',
  alarm: '到点接着做',
  scheduled: '定时运行',
  queue: '处理队列',
  email: '收到邮件',
};
/** The steps the services name. A step without a word here shows its own name. */
const STEPS: Readonly<Record<string, string>> = {
  'mail.receive': '收信',
  'mail.parse': '解析邮件',
  'mail.deliver': '投递邮件',
  'mail.accept': '收下邮件',
  'mail.create_event': '记下事件',
  'mail.summarize': '写摘要',
};
/** What a call inside a step does, by how its name begins. */
const CALLS: readonly (readonly [begin: string, words: string])[] = [
  ['d1_', '读写数据库'],
  ['durable_object_storage', '读写数据库'],
  ['r2_', '读写文件'],
  ['kv_', '读写缓存'],
  ['queue_', '放进队列'],
  ['ai_', '调用模型'],
];

const own = (words: Readonly<Record<string, string>>, name: string): string | undefined =>
  Object.hasOwn(words, name) ? words[name] : undefined;

export const requestName = ({ name, step }: Pick<Request, 'name' | 'step'>): string =>
  own(step ? STEPS : RUNS, name) ?? name;

/** The span is a call to an outside provider: the store gives the provider's name for those alone. */
export const isOutside = (span: Span): span is Span & { readonly target: string } =>
  span.target !== undefined && span.target !== '';

/** A span in words. A call inside the same service that is only named `fetch` is one to another service. */
export function spanName(span: Span, within = false): string {
  if (isOutside(span)) return `等 ${providerName(span.target)} 回答`;
  if (span.step || !within) return requestName(span);
  if (span.name === 'fetch') return '调用别的服务';
  return CALLS.find(([begin]) => span.name.startsWith(begin))?.[1] ?? span.name;
}

// ---- lists ----------------------------------------------------------------------------------------------------

/** The requests of one piece of work that a list shows, as one thing. */
export interface Work {
  /** The first of them: what the line is named after and what a click opens. */
  readonly first: Request;
  readonly start: number;
  /** From the start of the first to the end of the last. */
  readonly ms: number;
  /** What it did, in order, each thing once. */
  readonly did: readonly string[];
  readonly failed: boolean;
  /** Something inside it failed, though it went on. */
  readonly stumbled: boolean;
}

/** The pieces of work of one page of the list, the one that began last first. */
export function works(requests: readonly Request[]): Work[] {
  const pieces = new Map<number, Request[]>();
  for (const request of requests) {
    const steps = pieces.get(request.work);
    if (steps === undefined) pieces.set(request.work, [request]);
    else steps.push(request);
  }
  return [...pieces.values()]
    .map((steps) => {
      const sorted = steps.toSorted((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
      const first = sorted[0] as Request;
      const start = Date.parse(first.start_time);
      const end = Math.max(...steps.map((step) => Date.parse(step.start_time) + step.duration_ms));
      return {
        first,
        start,
        ms: end - start,
        did: [...new Set(sorted.map(requestName))],
        failed: steps.some((step) => step.failed),
        stumbled: steps.some((step) => step.failed_call_count > 0),
      };
    })
    .toSorted((a, b) => b.start - a.start);
}

/** The full bar of a duration: five minutes. */
const LONGEST_MS = 300_000;
/** How long, 0 to 1, each tenfold as wide as the last: most requests take milliseconds and a few take minutes. */
export const lengthShare = (ms: number): number => Math.min(1, Math.log10(Math.max(1, ms)) / Math.log10(LONGEST_MS));

// ---- one piece of work ----------------------------------------------------------------------------------------

/** A bar of a lane, in milliseconds since the work began. */
export interface Piece {
  readonly kind: 'own' | 'outside' | 'wait';
  readonly from: number;
  readonly to: number;
  readonly failed: boolean;
  readonly words: string;
}
export interface Lane {
  /** A service, or an outside provider. */
  readonly name: string;
  readonly outside: boolean;
  readonly pieces: readonly Piece[];
}

const endOf = (span: Span): number => span.start_ms + span.duration_ms;

export const lengthOf = (steps: readonly Step[]): number =>
  Math.max(0, ...steps.flatMap(({ spans }) => spans.map(endOf)));

/** A span with whether the service of the call above it ran it too. */
export interface Line {
  readonly span: Span;
  readonly within: boolean;
}

function linesOf({ spans }: Step): Line[] {
  const above: Span[] = [];
  return spans.map((span) => {
    above.length = span.depth;
    const parent = above.at(-1);
    above.push(span);
    return { span, within: parent !== undefined && span.service === parent.service };
  });
}

/** How many named steps a piece of work took; how many runs when none has a name. */
export function countSteps(steps: readonly Step[]): number {
  const named = steps.reduce((sum, { spans }) => sum + spans.filter(({ step }) => step).length, 0);
  return named === 0 ? steps.length : named;
}

/** One lane for each service and provider in the order the work reached them, with the time it lay waiting. */
export function lanesOf(steps: readonly Step[]): Lane[] {
  const lanes = new Map<string, { name: string; outside: boolean; pieces: Piece[] }>();
  const put = (name: string, piece: Piece) => {
    const outside = piece.kind === 'outside';
    const key = `${String(outside)} ${name}`;
    const lane = lanes.get(key) ?? { name, outside, pieces: [] };
    lanes.set(key, lane);
    lane.pieces.push(piece);
  };
  let done = 0;
  for (const step of steps) {
    const [root] = step.spans;
    if (root === undefined) continue;
    if (root.start_ms > done && done > 0)
      put(root.service, { kind: 'wait', from: done, to: root.start_ms, failed: false, words: '排队等' });
    done = Math.max(done, endOf(root));
    for (const { span, within } of linesOf(step)) {
      if (within && !isOutside(span)) continue;
      const piece = { from: span.start_ms, to: endOf(span), failed: span.failed, words: spanName(span) };
      if (isOutside(span)) put(span.target, { kind: 'outside', ...piece });
      else put(span.service, { kind: 'own', ...piece });
    }
  }
  return [...lanes.values()];
}

/** How long the stretches cover together. */
function covered(stretches: readonly (readonly [from: number, to: number])[]): number {
  let sum = 0;
  let end = 0;
  for (const [from, to] of stretches.toSorted((a, b) => a[0] - b[0])) {
    sum += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return sum;
}

/** Where the time of a piece of work went: in line, at outside providers, and in the services themselves. */
export function timeSpent(steps: readonly Step[]): { wait: number; outside: number; own: number } {
  const all = steps.flatMap(({ spans }) => spans);
  const roots = steps.flatMap(({ spans }) => spans.slice(0, 1));
  const span = (each: Span) => [each.start_ms, endOf(each)] as const;
  const busy = covered(roots.map(span));
  const outside = covered(all.filter(isOutside).map(span));
  return { wait: Math.max(0, lengthOf(steps) - busy), outside, own: Math.max(0, busy - outside) };
}

/** The spans worth a line of their own, in order: every step and failure, then the longest calls. */
export function telling(steps: readonly Step[], most: number): { shown: readonly Line[]; hidden: number } {
  const all = steps.flatMap(linesOf);
  const weight = ({ span }: Line) => (span.depth === 0 ? 2 : span.failed ? 1 : 0);
  const ranked = all.toSorted((a, b) => weight(b) - weight(a) || b.span.duration_ms - a.span.duration_ms);
  const kept = new Set(ranked.slice(0, most));
  return { shown: all.filter((line) => kept.has(line)), hidden: Math.max(0, all.length - most) };
}

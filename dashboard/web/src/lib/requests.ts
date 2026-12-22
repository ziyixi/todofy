/**
 * The trace store's answers (GetRequestsView, GetRequestTrace) as 请求 shows them: names in the page's words, the
 * stretch of time a chosen day is, and where the time of one piece of work went. Plain values, no charts.
 */
import type { RequestsView } from '@ziyixi/proto/dashboard/ui/v1/requests_view_wire';
import type { Request, Span, Step } from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import { formatDuration } from './format';
import { entryOf, type Reg } from './registry';

const HOUR_MS = 3_600_000;

/** Which requests the page asks for: ISO times, no end for "until now". */
export interface Stretch {
  readonly start: string;
  readonly end?: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The browser's day (YYYY-MM-DD), or the last 24 full hours for ''. */
export function stretchOf(day: string, now: number): Stretch {
  if (day === '') return { start: iso(Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS) };
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  const start = new Date(year, month - 1, date).getTime();
  const end = new Date(year, month - 1, date + 1).getTime();
  return end > now ? { start: iso(start) } : { start: iso(start), end: iso(end) };
}

/** One hour from `start` on. */
export const hourOf = (start: number): Stretch => ({ start: iso(start), end: iso(start + HOUR_MS) });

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

/**
 * A run and the step inside it are one thing to a reader: of each trace's requests at one service the named step is
 * kept, or the run when it has none.
 */
export function distinct(requests: readonly Request[]): Request[] {
  const kept = new Map<string, Request>();
  for (const request of requests) {
    const key = `${request.trace_id} ${request.service}`;
    const before = kept.get(key);
    if (before === undefined || (request.step && !before.step)) kept.set(key, request);
  }
  return [...kept.values()];
}

/** The steps of one piece of work, seen from outside: what began it, and when the last of them ended. */
export interface Work {
  readonly first: Request;
  readonly start: number;
  readonly ms: number;
  readonly steps: number;
  readonly failed: boolean;
}

/** The pieces of work among `requests`, the one that began last first. */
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
      return { first, start, ms: end - start, steps: steps.length, failed: steps.some((step) => step.failed) };
    })
    .toSorted((a, b) => b.start - a.start);
}

export interface Totals {
  readonly requests: number;
  readonly steps: number;
  readonly failed: number;
}

export function totals({ summary }: Pick<RequestsView, 'summary'>): Totals {
  const sum = (of: 'request_count' | 'step_count' | 'failed_count') =>
    summary.services.reduce((all, service) => all + service[of], 0);
  return { requests: sum('request_count'), steps: sum('step_count'), failed: sum('failed_count') };
}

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

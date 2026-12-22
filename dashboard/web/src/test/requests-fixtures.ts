/**
 * A synthetic trace store behind 请求追踪 (GetRequestCounts, ListRequests, GetRequestWork): twenty days of invented requests,
 * the same on every run, counted and listed as they are asked for, and one mail's whole way.
 */
import type { ListRequestsResponse } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { RequestCounts, RequestWork } from '@ziyixi/proto/dashboard/ui/v1/requests_wire';
import type { DurationBand, Request, Span, Step } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';

const HOUR = 3_600_000;
const HOURS = 20 * 24;

/** A scenario's answers of 请求追踪. */
export interface RequestAnswers {
  /** What the store keeps; absent: keptRequests(NOW); null: it does not answer. */
  requests?: readonly Request[] | null;
  /** ListRequests in place of the pages of `requests`. */
  requestPage?: (query: URLSearchParams) => ListRequestsResponse;
  /** A piece of work (GetRequestWork); absent: requestWork(); null: the store has nothing under it. */
  requestWork?: RequestWork | null;
}

export const MAIL_TRACE = '1'.repeat(32);
const trace = (index: number) => index.toString(16).padStart(32, '0');
const iso = (ms: number) => new Date(ms).toISOString();

/** What the services run besides the mails: how often in a busy hour, and how long it usually takes. */
const RUNS = [
  ['tasks', 'fetch', 5, 30],
  ['model-router', 'fetch', 3, 2600],
  ['personal-mcp', 'fetch', 2, 95],
  ['mailsort', 'mail.sort', 2, 620],
  ['recall', 'fetch', 2, 33],
  ['home', 'scheduled', 2, 840],
  ['watch', 'alarm', 1, 210],
  ['links', 'fetch', 1, 6],
] as const;

/** Numbers from 0 to 1 that look random and are the same on every run. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16_807) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

function request(
  [trace_id, work]: readonly [string, number],
  at: number,
  service: string,
  name: string,
  duration_ms: number,
): Request {
  const step = name.includes('.');
  const start_time = iso(at);
  return { trace_id, work, service, name, step, start_time, duration_ms, failed: false, failed_call_count: 0 };
}

/** The steps of a mail, as the list names them; the same as in requestWork(). */
function mailSteps(piece: readonly [string, number], at: number): Request[] {
  return [
    request(piece, at, 'mail-hero', 'mail.receive', 26),
    request(piece, at + 1026, 'mail-hero', 'mail.parse', 41),
    request(piece, at + 2070, 'mail-hero', 'mail.deliver', 58),
    request(piece, at + 2090, 'todofy', 'mail.accept', 22),
    request(piece, at + 3110, 'todofy-core', 'mail.summarize', 2440),
  ];
}

/** Everything kept, newest first: more by day than by night, a few failures, and a mail nine minutes ago. */
export function keptRequests(now: number): Request[] {
  const next = sequence(20_261_211);
  const kept = mailSteps([MAIL_TRACE, 1], now - 9 * 60_000);
  let work = 1;
  for (let back = 0; back < HOURS; back += 1) {
    const from = Math.floor(now / HOUR) * HOUR - back * HOUR;
    const busy = 0.25 + 0.75 * Math.abs(Math.sin((HOURS - back) / 7.6));
    for (const [service, name, most, usual] of RUNS)
      for (let left = Math.round(most * busy * (0.5 + next())); left > 0; left -= 1) {
        work += 1;
        const at = from + Math.floor(next() * HOUR);
        const made = request([trace(work), work], at, service, name, Math.round(usual * (0.4 + 9 * next() ** 6)));
        const failed = next() > 0.985;
        if (at < now - 10 * 60_000) kept.push({ ...made, failed, failed_call_count: failed ? 1 : 0 });
      }
    work += 1;
    if (back > 0 && next() < busy) kept.push(...mailSteps([trace(work), work], from + Math.floor(next() * HOUR)));
  }
  return kept.toSorted((a, b) => Date.parse(b.start_time) - Date.parse(a.start_time));
}

const BANDS: readonly (readonly [DurationBand, below: number])[] = [
  ['under_10_ms', 10],
  ['under_100_ms', 100],
  ['under_1_s', 1000],
  ['under_10_s', 10_000],
  ['under_1_min', 60_000],
  ['from_1_min', Infinity],
];
const bandOf = ({ duration_ms }: Request) => BANDS.find(([, below]) => duration_ms < below)?.[0];

type Condition = 'time' | 'service' | 'operation' | 'duration';

/** The requests an address asks for (`selector.…`), leaving out one of its conditions. */
function asked(kept: readonly Request[], query: URLSearchParams, without?: Condition): Request[] {
  const value = (name: string) => query.get(`selector.${name}`);
  const from = Date.parse(value('start_time') ?? '2000-01-01');
  const to = Date.parse(value('end_time') ?? '2100-01-01');
  const same = (condition: Condition, own: string | undefined) =>
    without === condition || value(condition) === null || value(condition) === own;
  return kept.filter((each) => {
    const at = Date.parse(each.start_time);
    return (
      (without === 'time' || (at >= from && at < to)) &&
      same('service', each.service) &&
      same('operation', each.name) &&
      same('duration', bandOf(each)) &&
      (value('failed_only') === null || each.failed)
    );
  });
}

/** The requests under what each has of `keyOf`. */
function grouped<Key>(requests: readonly Request[], keyOf: (request: Request) => Key): Map<Key, Request[]> {
  const groups = new Map<Key, Request[]>();
  for (const each of requests) {
    const own = groups.get(keyOf(each));
    if (own === undefined) groups.set(keyOf(each), [each]);
    else own.push(each);
  }
  return groups;
}

const tally = (requests: readonly Request[]) => ({
  request_count: requests.length,
  failed_count: requests.filter(({ failed }) => failed).length,
});

function countedBy<Key extends string>(requests: readonly Request[], keyOf: (request: Request) => Key) {
  return [...grouped(requests, keyOf)]
    .map(([key, own]) => ({ key, ...tally(own), max_ms: Math.max(...own.map((each) => each.duration_ms)) }))
    .toSorted((a, b) => b.request_count - a.request_count);
}

/** GetRequestCounts for an address's query. */
export function requestCounts(kept: readonly Request[], query: URLSearchParams, now: number): RequestCounts {
  const oldest = kept.at(-1);
  const first = Math.floor((oldest === undefined ? now : Date.parse(oldest.start_time)) / HOUR);
  const all = asked(kept, query, 'time');
  const hours = grouped(all, ({ start_time }) => Math.floor(Date.parse(start_time) / HOUR) - first);
  const byHour = Array.from({ length: Math.floor(now / HOUR) - first + 1 }, (_, hour) => tally(hours.get(hour) ?? []));
  const service = query.get('selector.service');
  const long = grouped(asked(kept, query, 'duration'), bandOf);
  return {
    name: 'requestCounts',
    counts: {
      hours_start_time: iso(first * HOUR),
      hourly_counts: byHour.map(({ request_count }) => request_count),
      hourly_failed_counts: byHour.map(({ failed_count }) => failed_count),
      services: countedBy(asked(kept, query, 'service'), (each) => each.service).map(({ key, ...rest }) => ({
        service: key,
        ...rest,
      })),
      names:
        service === null
          ? []
          : countedBy(asked(kept, query, 'operation'), (each) => each.name).map(({ key, ...rest }) => ({
              name: key,
              step: key.includes('.'),
              ...rest,
            })),
      durations: BANDS.map(([duration]) => ({ duration, ...tally(long.get(duration) ?? []) })),
    },
  };
}

/** ListRequests for an address's query; a page's token is the place of its first request. */
export function requestPage(kept: readonly Request[], query: URLSearchParams): ListRequestsResponse {
  const found = asked(kept, query);
  const from = Number(query.get('page_token') ?? 0);
  const to = from + Number(query.get('page_size') ?? 50);
  return { requests: found.slice(from, to), next_page_token: to < found.length ? String(to) : '' };
}

function span(depth: number, service: string, name: string, start_ms: number, duration_ms: number): Span {
  return {
    depth,
    service,
    name,
    step: name.includes('.'),
    start_ms,
    duration_ms,
    failed: false,
  };
}

/** One mail from its arrival to its summary: two waits in line, a call to another service and one to a model. */
export function requestWork(patch: { readonly failed?: boolean } = {}): RequestWork {
  const failed = patch.failed === true;
  const steps: Step[] = [
    {
      spans: [
        span(0, 'mail-hero', 'mail.receive', 0, 26),
        span(1, 'mail-hero', 'r2_put', 3, 14),
        span(1, 'mail-hero', 'durable_object_storage_exec', 18, 5),
      ],
    },
    { spans: [span(0, 'mail-hero', 'mail.parse', 1026, 41), span(1, 'mail-hero', 'r2_get', 1028, 11)] },
    {
      spans: [
        span(0, 'mail-hero', 'mail.deliver', 2070, 58),
        span(1, 'mail-hero', 'fetch', 2076, 48),
        span(2, 'todofy', 'mail.accept', 2090, 22),
        span(3, 'todofy', 'd1_batch', 2094, 13),
      ],
    },
    {
      spans: [
        { ...span(0, 'todofy-core', 'mail.summarize', 3110, 2440), failed },
        span(1, 'model-router', 'fetch', 3124, 2360),
        {
          ...span(2, 'model-router', 'fetch', 3150, 2310),
          target: 'anthropic',
          failed,
          http_status: failed ? 529 : 200,
        },
        span(1, 'todofy-core', 'd1_batch', 5502, 30),
      ],
    },
  ];
  return { name: `requestWorks/${MAIL_TRACE}`, work: { steps, cut: false } };
}

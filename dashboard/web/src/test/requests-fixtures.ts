/** Synthetic answers of 请求 (GetRequestsView, GetRequestTrace): a day of invented counts and one mail's whole way. */
import type { RequestsView, RequestTrace } from '@ziyixi/proto/dashboard/ui/v1/requests_view_wire';
import type { Day, Request, ServiceSummary, Span, Step } from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HOURS = 24;

/** A scenario's answers of 请求. */
export interface RequestAnswers {
  /** The requests (GetRequestsView); absent: requestsView(NOW); null: the read fails. */
  requests?: RequestsView | null;
  /** A piece of work (GetRequestTrace); absent: requestTrace(); null: the store has nothing under it. */
  requestTrace?: RequestTrace | null;
}

export const MAIL_TRACE = '1'.repeat(32);
const trace = (index: number) => index.toString(16).padStart(32, '0');
const iso = (ms: number) => new Date(ms).toISOString();

/** What each service ran: requests in a busy hour, how many of ten have a named step, and the usual and longest times. */
const SERVICES = [
  ['mail-hero', 'fetch', 38, 6, 24, 410, 2100],
  ['todofy', 'fetch', 31, 3, 41, 690, 3400],
  ['tasks', 'fetch', 27, 0, 18, 160, 940],
  ['model-router', 'fetch', 22, 0, 1900, 8200, 24_600],
  ['personal-mcp', 'fetch', 17, 0, 95, 1300, 4100],
  ['mailsort', 'scheduled', 12, 4, 620, 4800, 11_200],
  ['recall', 'fetch', 11, 0, 33, 540, 1900],
  ['home', 'scheduled', 6, 0, 840, 2600, 5200],
  ['watch', 'alarm', 5, 2, 210, 3900, 9800],
  ['links', 'fetch', 3, 0, 6, 14, 48],
] as const;

/** More by day than by night, the same on every run. */
const busy = (hour: number, service: number) => 0.35 + 0.65 * Math.abs(Math.sin((hour + service * 0.7) / 4));

function summaryOf(index: number): ServiceSummary {
  const [service, , most, stepped, median_ms, p95_ms, max_ms] = SERVICES[index] as (typeof SERVICES)[number];
  const hourly_counts = Array.from({ length: HOURS }, (_, hour): number => Math.round(most * busy(hour, index)));
  const hourly_failed_counts = hourly_counts.map((_, hour): number =>
    (service === 'model-router' && hour === 9) || (service === 'watch' && hour === 15) ? 2 : 0,
  );
  const request_count = hourly_counts.reduce((sum, count) => sum + count, 0);
  return {
    service,
    request_count,
    step_count: Math.round((request_count * stepped) / 10),
    failed_count: hourly_failed_counts.reduce((sum, count) => sum + count, 0),
    median_ms,
    p95_ms,
    max_ms,
    hourly_counts,
    hourly_failed_counts,
  };
}

function request(
  at: number,
  service: string,
  name: string,
  duration_ms: number,
  patch: Partial<Request> = {},
): Request {
  return {
    trace_id: trace(Math.floor(at / 1000)),
    work: 1,
    service,
    name,
    step: name.includes('.'),
    start_time: iso(at),
    duration_ms,
    failed: false,
    failed_call_count: 0,
    ...patch,
  };
}

/** The steps of the mail, as the list names them; the same as in requestTrace(). */
function mailSteps(at: number): Request[] {
  const mail = { trace_id: MAIL_TRACE, work: 1 };
  return [
    request(at, 'mail-hero', 'mail.receive', 26, mail),
    request(at + 1026, 'mail-hero', 'mail.parse', 41, mail),
    request(at + 2070, 'mail-hero', 'mail.deliver', 58, mail),
    request(at + 2090, 'todofy', 'mail.accept', 22, mail),
    request(at + 3110, 'todofy-core', 'mail.summarize', 2440, mail),
  ];
}

function daysTo(now: number): Day[] {
  return Array.from({ length: 40 }, (_, back) => {
    const day = iso(now - back * DAY).slice(0, 10);
    const count = Math.round(2600 + 700 * Math.sin(back / 2.3));
    return back === 0
      ? { day, archived: false }
      : { day, request_count: count, failed_count: back % 6 === 2 ? 7 : 0, archived: true };
  });
}

export function requestsView(now: number): RequestsView {
  const start = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const at = now - 9 * 60_000;
  const others = Array.from({ length: 12 }, (_, index) =>
    request(at - (index + 1) * 11 * 60_000, 'mailsort', 'mail.sort', 420 + index * 60, { work: index + 2 }),
  );
  return {
    name: 'requestsView',
    days: { days: daysTo(now) },
    summary: {
      start_time: iso(start),
      end_time: iso(now),
      services: SERVICES.map((_, index) => summaryOf(index)).toSorted((a, b) => b.request_count - a.request_count),
    },
    steps: { requests: [...mailSteps(at).toReversed(), ...others] },
    slowest: {
      requests: [
        request(now - 5 * HOUR, 'model-router', 'fetch', 24_600),
        request(now - 7 * HOUR, 'model-router', 'fetch', 19_300),
        request(now - 3 * HOUR, 'mailsort', 'scheduled', 11_200),
        request(now - 2 * HOUR, 'watch', 'alarm', 9800),
        request(now - 11 * HOUR, 'home', 'scheduled', 5200),
        request(now - 6 * HOUR, 'personal-mcp', 'fetch', 4100),
        request(now - 4 * HOUR, 'todofy', 'fetch', 3400),
        request(at + 3110, 'todofy-core', 'mail.summarize', 2440, { trace_id: MAIL_TRACE }),
      ],
    },
    failed: {
      requests: [
        request(now - 8 * HOUR, 'watch', 'alarm', 9800, { failed: true, failed_call_count: 1 }),
        request(now - 14 * HOUR, 'model-router', 'fetch', 1200, { failed: true, failed_call_count: 2 }),
      ],
    },
  };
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
export function requestTrace(patch: { readonly failed?: boolean } = {}): RequestTrace {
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
  return { name: `requestTraces/${MAIL_TRACE}`, work: { steps, cut: false } };
}

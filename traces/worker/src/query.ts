/** traces.query.v1's answers, from the rows (store.ts) and, for an older day, the archive (archive.ts). */
import { create, type DescMessage, type MessageShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import {
  GetWorkRequestSchema,
  ListDaysResponseSchema,
  ListRequestsRequestSchema,
  ListRequestsResponseSchema,
  RequestOrder,
  GetWorkResponseSchema,
  SummarizeRequestsRequestSchema,
  SummarizeRequestsResponseSchema,
} from '@ziyixi/proto/traces/query/v1/traces_query_service_pb';
import type * as wire from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { Archive } from './archive.ts';
import type { Span } from './otlp.ts';
import type { RequestRow } from './rows.ts';
import { DAY_MS, dayOf, LIVE_DAYS, type HourRow, type Store, type Stretch } from './store.ts';
import { steps, type Step } from './work.ts';

/** What the object answers its entrypoint: a refusal is a value here, and an Error for the caller (service.ts). */
export type Answer<T> = { readonly ok: T } | { readonly refused: wire.ErrorCode };

const DEFAULT_LIMIT = 100;
const HOUR_MS = 3_600_000;
/** A day on which the clocks go back. */
const MAX_HOURS = 25;
const MAX_STEPS = 500;
const MAX_STEP_SPANS = 1000;
/** Spans of one answer in all: a Home page draws them, and an RPC answer has a size limit. */
const MAX_SPANS = 5000;

function read<Desc extends DescMessage>(schema: Desc, input: unknown): MessageShape<Desc> | null {
  try {
    return fromWire(schema, input as never, { strict: true }).message;
  } catch {
    return null;
  }
}

/** The stretch of time a request names, or null for one that ends before it starts or is too long. */
function stretchOf(
  asked: { startTime?: Timestamp | undefined; endTime?: Timestamp | undefined },
  now: number,
): Stretch | null {
  const to = asked.endTime === undefined ? now : timestampMs(asked.endTime);
  const from = asked.startTime === undefined ? to - DAY_MS : timestampMs(asked.startTime);
  return from < to && to - from <= MAX_HOURS * HOUR_MS ? { from, to } : null;
}

export function listDays(store: Store, now: number): wire.ListDaysResponse {
  const archived = store.archivedDays().map(({ day, requests, failed }) => ({
    day,
    requestCount: requests,
    failedCount: failed,
    archived: true,
  }));
  const known = new Set(archived.map(({ day }) => day));
  const open = Array.from({ length: LIVE_DAYS + 1 }, (_, back) => dayOf(now - back * DAY_MS))
    .filter((day) => !known.has(day) && store.isLive(day))
    .map((day) => ({ day, archived: false }));
  return toWire(ListDaysResponseSchema, create(ListDaysResponseSchema, { days: [...open, ...archived] }));
}

/** Numbers the pieces of work of a list, from 1: rows that share a trace or a joining ID are one piece. */
export function workNumbers(rows: readonly Pick<RequestRow, 'trace' | 'keys'>[]): number[] {
  const parent = rows.map((_, index) => index);
  const root = (index: number): number => {
    let at = index;
    for (let up = parent[at] ?? at; up !== at; up = parent[at] ?? at) at = up;
    return at;
  };
  const first = new Map<string, number>();
  for (const [index, { trace, keys }] of rows.entries())
    for (const key of [`trace:${trace}`, ...keys]) {
      const other = first.get(key);
      if (other === undefined) first.set(key, index);
      else parent[Math.max(root(index), root(other))] = Math.min(root(index), root(other));
    }
  const numbers = new Map<number, number>();
  return rows.map((_, index) => {
    const at = root(index);
    const number = numbers.get(at) ?? numbers.size + 1;
    numbers.set(at, number);
    return number;
  });
}

export async function listRequests(
  store: Store,
  archive: Archive,
  input: unknown,
  now: number,
): Promise<Answer<wire.ListRequestsResponse>> {
  const request = read(ListRequestsRequestSchema, input);
  const stretch = request === null ? null : stretchOf(request, now);
  if (request === null || stretch === null) return { refused: 'invalid_input' };
  await archive.open(stretch, now);
  const rows = store.requests({
    ...stretch,
    slowest: request.order === RequestOrder.SLOWEST,
    failedOnly: request.failedOnly,
    stepsOnly: request.stepsOnly,
    service: request.service,
    limit: request.limit || DEFAULT_LIMIT,
  });
  const numbers = workNumbers(rows);
  const requests = rows.map((row, index) => ({
    traceId: row.trace,
    work: numbers[index] ?? 1,
    service: row.service,
    entry: row.entry,
    name: row.name,
    step: row.step,
    startTime: timestampFromMs(Math.floor(row.start)),
    durationMs: row.ms,
    failed: row.failed,
    failedCallCount: row.errors,
  }));
  return { ok: toWire(ListRequestsResponseSchema, create(ListRequestsResponseSchema, { requests })) };
}

const sum = (rows: readonly HourRow[], of: (row: HourRow) => number) => rows.reduce((all, row) => all + of(row), 0);

export async function summarizeRequests(
  store: Store,
  archive: Archive,
  input: unknown,
  now: number,
): Promise<Answer<wire.SummarizeRequestsResponse>> {
  const request = read(SummarizeRequestsRequestSchema, input);
  const stretch = request === null ? null : stretchOf(request, now);
  if (stretch === null) return { refused: 'invalid_input' };
  await archive.open(stretch, now);
  const hours = Array.from({ length: Math.ceil((stretch.to - stretch.from) / HOUR_MS) }, (_, hour) => hour);
  const durations = new Map(store.durations(stretch).map((row) => [row.service, row]));
  const services = [...Map.groupBy(store.hours(stretch), ({ service }) => service)].map(([service, rows]) => {
    const byHour = new Map(rows.map((row) => [row.hour, row]));
    return {
      service,
      requestCount: sum(rows, (row) => row.requests),
      stepCount: sum(rows, (row) => row.steps),
      failedCount: sum(rows, (row) => row.failed),
      medianMs: durations.get(service)?.median ?? 0,
      p95Ms: durations.get(service)?.p95 ?? 0,
      maxMs: Math.max(...rows.map((row) => row.longest)),
      hourlyCounts: hours.map((hour) => byHour.get(hour)?.requests ?? 0),
      hourlyFailedCounts: hours.map((hour) => byHour.get(hour)?.failed ?? 0),
    };
  });
  const answer = create(SummarizeRequestsResponseSchema, {
    startTime: timestampFromMs(stretch.from),
    endTime: timestampFromMs(stretch.to),
    services: services.sort((a, b) => b.requestCount - a.requestCount || a.service.localeCompare(b.service)),
  });
  return { ok: toWire(SummarizeRequestsResponseSchema, answer) };
}

const spanFields = (span: Span, depth: number, start: number) => ({
  depth,
  service: span.service,
  entry: span.entry,
  name: span.step || span.name,
  step: span.step !== '',
  target: span.target,
  startMs: Math.max(0, span.start - start),
  durationMs: span.ms,
  failed: span.failed,
  httpStatus: span.http,
});

/** The steps an answer holds, and whether something was left out. */
function bounded(all: readonly Step[]): { readonly kept: readonly Step[]; readonly cut: boolean } {
  let left = MAX_SPANS;
  const kept = all.slice(0, MAX_STEPS).map(({ root, spans }) => {
    const own = spans.slice(0, Math.min(MAX_STEP_SPANS, left));
    left -= own.length;
    return { root, spans: own };
  });
  const count = (list: readonly Step[]) => list.reduce((sum, { spans }) => sum + spans.length, 0);
  return { kept: kept.filter(({ spans }) => spans.length > 0), cut: count(kept) < count(all) };
}

export async function getWork(
  store: Store,
  archive: Archive,
  input: unknown,
  now: number,
): Promise<Answer<wire.GetWorkResponse>> {
  const request = read(GetWorkRequestSchema, input);
  if (request === null) return { refused: 'invalid_input' };
  if (request.startTime !== undefined) {
    const from = timestampMs(request.startTime);
    await archive.open({ from, to: from + 1 }, now);
  }
  const { kept, cut } = bounded(steps(store.spansOf(store.related(request.traceId))));
  const start = kept[0]?.root.start;
  if (start === undefined) return { refused: 'not_found' };
  const answer = create(GetWorkResponseSchema, {
    steps: kept.map(({ spans }) => ({ spans: spans.map(({ span, depth }) => spanFields(span, depth, start)) })),
    cut,
  });
  return { ok: toWire(GetWorkResponseSchema, answer) };
}

/** traces.query.v2's answers, from the rows (store.ts) and, for an older day, the archive (archive.ts). */
import { create, type DescMessage, type MessageShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  CountRequestsRequestSchema,
  CountRequestsResponseSchema,
  DurationBand,
  GetWorkRequestSchema,
  GetWorkResponseSchema,
  ListRequestsRequestSchema,
  ListRequestsResponseSchema,
  type RequestSelector,
} from '@ziyixi/proto/traces/query/v2/traces_query_service_pb';
import type * as wire from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { Archive } from './archive.ts';
import { countAll } from './count.ts';
import type { Span } from './otlp.ts';
import type { RequestRow } from './rows.ts';
import { dayOf, HOUR_MS, lastDay, type Place, type RequestFilter, type Store } from './store.ts';
import { steps, type Step } from './work.ts';

/** What the object answers its entrypoint: a refusal is a value here, and an Error for the caller (service.ts). */
export type Answer<T> = { readonly ok: T } | { readonly refused: wire.ErrorCode };

/** The bands of store.ts by their places. */
const BANDS: readonly DurationBand[] = [
  DurationBand.UNDER_10_MS,
  DurationBand.UNDER_100_MS,
  DurationBand.UNDER_1_S,
  DurationBand.UNDER_10_S,
  DurationBand.UNDER_1_MIN,
  DurationBand.FROM_1_MIN,
];
const DEFAULT_PAGE = 100;
/** Days one page looks through. */
const PAGE_DAYS = 20;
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

/** What a call selects, or null for a time that ends before it starts. */
function filterOf(asked: RequestSelector | undefined, now: number): RequestFilter | null {
  const from = asked?.startTime === undefined ? 0 : timestampMs(asked.startTime);
  const to = asked?.endTime === undefined ? now + HOUR_MS : timestampMs(asked.endTime);
  const duration = asked?.duration ?? DurationBand.UNSPECIFIED;
  if (from >= to) return null;
  return {
    from,
    to,
    service: asked?.service ?? '',
    name: asked?.operation ?? '',
    failedOnly: asked?.failedOnly ?? false,
    band: duration === DurationBand.UNSPECIFIED ? null : BANDS.indexOf(duration),
  };
}

export function countRequests(store: Store, input: unknown, now: number): Answer<wire.CountRequestsResponse> {
  const request = read(CountRequestsRequestSchema, input);
  const filter = request === null ? null : filterOf(request.selector, now);
  if (filter === null) return { refused: 'invalid_input' };
  const { first, hours, services, names, bands } = countAll(store, filter, now);
  const answer = create(CountRequestsResponseSchema, {
    hoursStartTime: timestampFromMs(first * HOUR_MS),
    hourlyCounts: hours.map(({ requests }) => requests),
    hourlyFailedCounts: hours.map(({ failed }) => failed),
    services: services.map(({ service, tally }) => ({
      service,
      requestCount: tally.requests,
      failedCount: tally.failed,
      maxMs: tally.longest,
    })),
    names: names.map(({ name, step, tally }) => ({
      name,
      step,
      requestCount: tally.requests,
      failedCount: tally.failed,
      maxMs: tally.longest,
    })),
    durations: BANDS.map((duration, band) => ({
      duration,
      requestCount: bands[band]?.requests ?? 0,
      failedCount: bands[band]?.failed ?? 0,
    })),
  });
  return { ok: toWire(CountRequestsResponseSchema, answer) };
}

// ---- pages ------------------------------------------------------------------------------------------------------------

const PLACE = /^(\d{4}-\d{2}-\d{2})(?:-(\d{1,14})(?:\.(\d{1,6}))?-([0-9a-f]{1,32})-([0-9a-f]{1,32}))?$/;

function placeText({ day, after }: Place): string {
  return after === null ? day : [day, after.start, after.trace, after.span].join('-');
}

function placeOf(token: string): Place | null {
  const [, day, whole, part, trace, span] = PLACE.exec(token) ?? [];
  if (day === undefined) return null;
  if (whole === undefined || trace === undefined || span === undefined) return { day, after: null };
  return { day, after: { start: Number(`${whole}.${part ?? 0}`), trace, span } };
}

interface Page {
  readonly rows: readonly RequestRow[];
  readonly next: Place | null;
}

/**
 * A page from `place` on, day by day from the newest. A day that has to come back from the archive takes seconds, so it
 * is opened only for a page that has nothing yet.
 */
async function pageOf(
  { store, archive }: { readonly store: Store; readonly archive: Archive },
  filter: RequestFilter,
  place: Place,
  size: number,
  now: number,
): Promise<Page> {
  const rows: RequestRow[] = [];
  const days = store.daysWith(filter, place.day, PAGE_DAYS + 1);
  for (const [index, day] of days.entries()) {
    const start: Place = day === place.day ? place : { day, after: null };
    const away = archive.isAway(day);
    if (index === PAGE_DAYS || (away && rows.length > 0)) return { rows, next: start };
    await archive.open(day, now);
    const left = size - rows.length;
    const found = store.requests(filter, start, left + 1);
    rows.push(...found.slice(0, left));
    const last = rows.at(-1);
    if (found.length > left && last !== undefined) return { rows, next: { day, after: last } };
    const following = days[index + 1];
    if (following !== undefined && rows.length === size) return { rows, next: { day: following, after: null } };
  }
  return { rows, next: null };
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
  const filter = request === null ? null : filterOf(request.selector, now);
  if (request === null || filter === null) return { refused: 'invalid_input' };
  const place = request.pageToken === '' ? { day: lastDay(filter.to), after: null } : placeOf(request.pageToken);
  if (place === null) return { refused: 'invalid_input' };
  const { rows, next } = await pageOf({ store, archive }, filter, place, request.pageSize || DEFAULT_PAGE, now);
  const numbers = workNumbers(rows);
  const answer = create(ListRequestsResponseSchema, {
    requests: rows.map((row, index) => ({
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
    })),
    nextPageToken: next === null ? '' : placeText(next),
  });
  return { ok: toWire(ListRequestsResponseSchema, answer) };
}

// ---- one piece of work ------------------------------------------------------------------------------------------------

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
    const start = timestampMs(request.startTime);
    const then = { from: start, to: start + 1, service: '', name: '', failedOnly: false, band: null };
    // What it called stands under the day it started; it may itself stand under the next one, whose hours then say so.
    for (const day of new Set([dayOf(start), ...store.daysWith(then, lastDay(start), 2)])) await archive.open(day, now);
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

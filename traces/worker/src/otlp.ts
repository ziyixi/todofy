/**
 * Reads an OTLP/HTTP JSON export (opentelemetry-proto ExportTraceServiceRequest) and keeps only what a timeline
 * needs: IDs, the service, the span's name and kind, its times, its status and the few attributes named here.
 *
 * The runtime's own spans also carry full URLs with their queries, mail addresses, SQL text, object keys and the
 * caller's place. None of that is read, so none of it can be stored: this is an allow-list, and an attribute the
 * platform adds later stays out until it is named here.
 */
export interface Span {
  readonly trace: string;
  readonly id: string;
  readonly parent: string;
  readonly service: string;
  /** The Durable Object class or named entrypoint that ran it, when the service has several. */
  readonly entry: string;
  readonly name: string;
  /** Epoch milliseconds with the runtime's fraction. */
  readonly start: number;
  readonly ms: number;
  readonly failed: boolean;
  /** The HTTP status, 0 without one. */
  readonly http: number;
  /** The provider an outgoing request went to; empty for the account's own services and for any host not named here. */
  readonly target: string;
  readonly step: string;
  readonly work: readonly string[];
  readonly links: readonly string[];
}

export const MAX_SPANS = 5_000;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
/** Names of code: a handler, a binding operation, a step. Anything with other characters could be content. */
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const WORK_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{7,79}$/;
/** A watched site's or a feed's host says what the owner reads, so only these are kept, by name. */
const TARGETS: ReadonlyMap<string, string> = new Map([
  ['api.anthropic.com', 'anthropic'],
  ['api.openai.com', 'openai'],
  ['generativelanguage.googleapis.com', 'google-ai'],
  ['gmail.googleapis.com', 'gmail'],
  ['api.dropboxapi.com', 'dropbox'],
  ['content.dropboxapi.com', 'dropbox'],
  ['api.cloudflare.com', 'cloudflare-api'],
]);
/** OTLP StatusCode ERROR. */
const STATUS_ERROR = 2;

type Json = Readonly<Record<string, unknown>>;
const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const matching = (value: unknown, pattern: RegExp): string => (pattern.test(text(value)) ? text(value) : '');

/** The scalar attributes by key (OTLP writes an int64 as a decimal string). */
function attributes(value: unknown): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const item of list(value)) {
    const { key, value: any } = object(item);
    const { stringValue, intValue } = object(any);
    const scalar = stringValue ?? intValue;
    if (typeof key === 'string' && (typeof scalar === 'string' || typeof scalar === 'number'))
      found.set(key, String(scalar));
  }
  return found;
}

/** Nanoseconds as a decimal string → milliseconds, without losing the microseconds a double has room for. */
function milliseconds(value: unknown): number | null {
  const digits = typeof value === 'number' ? String(value) : text(value);
  if (!/^\d{16,20}$/.test(digits)) return null;
  return Number(digits.slice(0, -6)) + Number(digits.slice(-6)) / 1e6;
}

function linked(value: unknown): readonly string[] {
  return list(value)
    .map((link) => matching(object(link).traceId, TRACE_ID))
    .filter(Boolean);
}

function failure(span: Json, found: ReadonlyMap<string, string>, http: number): boolean {
  const outcome = found.get('cloudflare.outcome');
  return (
    object(span.status).code === STATUS_ERROR ||
    (outcome !== undefined && outcome !== 'ok') ||
    // A step that threw: the platform marks only a run that ended on the error.
    found.get('todofy.failed') === 'true' ||
    http >= 500
  );
}

function read(value: unknown, resource: ReadonlyMap<string, string>): Span | null {
  const span = object(value);
  const trace = matching(span.traceId, TRACE_ID);
  const id = matching(span.spanId, SPAN_ID);
  const start = milliseconds(span.startTimeUnixNano);
  const end = milliseconds(span.endTimeUnixNano);
  const service = matching(resource.get('service.name'), NAME);
  if (!trace || !id || !service || start === null || end === null) return null;
  const found = attributes(span.attributes);
  const http = Number(found.get('http.response.status_code') ?? 0) || 0;
  return {
    trace,
    id,
    parent: matching(span.parentSpanId, SPAN_ID),
    service,
    entry: matching(found.get('cloudflare.entrypoint') ?? resource.get('cloudflare.entrypoint'), NAME),
    name: matching(span.name, NAME) || 'span',
    start,
    ms: Math.max(0, end - start),
    failed: failure(span, found, http),
    http,
    target: TARGETS.get(found.get('server.address') ?? '') ?? '',
    step: matching(found.get('todofy.step'), NAME),
    work: (found.get('todofy.work') ?? '').split(',').filter((key) => WORK_ID.test(key)),
    links: linked(span.links),
  };
}

/** The export's spans, at most MAX_SPANS; a span that is not whole is left out, the rest are kept. */
export function readExport(body: unknown): Span[] {
  const spans: Span[] = [];
  for (const entry of list(object(body).resourceSpans)) {
    const { resource, scopeSpans } = object(entry);
    const described = attributes(object(resource).attributes);
    for (const scope of list(scopeSpans))
      for (const value of list(object(scope).spans)) {
        const span = spans.length < MAX_SPANS ? read(value, described) : null;
        if (span !== null) spans.push(span);
      }
  }
  return spans;
}

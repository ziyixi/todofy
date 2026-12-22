/**
 * What an application adds to the spans the Workers runtime makes by itself (README.md).
 *
 * The runtime already times every handler, binding call and outgoing fetch, and carries one trace through service
 * bindings and Durable Object calls. Two things it cannot know: which later run continues the same work (an alarm, a
 * job, a retry), and the caller of a request that came over the public network. `step` states the first, `inject` and
 * `extract` carry the second as the W3C `traceparent` header.
 *
 * Every function is safe to call anywhere: without an installed tracer (Node tests, a Worker without tracing) it does
 * nothing, and a tracer that throws is ignored. Nothing here waits, retries or stores.
 */

/** The parts of a runtime span this package uses. */
export interface Span {
  setAttribute(key: string, value: string): unknown;
  spanContext(): SpanContext;
  addLink?(link: { context: SpanContext }): unknown;
}
export interface SpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
}
/** The parts of `tracing` from `cloudflare:workers` this package uses. */
export interface Tracer {
  getActiveSpan(): Span | undefined;
  enterSpan<T>(name: string, run: (span: Span) => T): T;
}

/** The step's name: a constant of the code, such as `mail.parse`. */
export const STEP = 'todofy.step';
/** The IDs of the work a step belongs to, comma-separated. Steps that share one belong together, whenever they ran. */
export const WORK = 'todofy.work';
/** Set when a step threw or rejected, which the runtime does not record on a span of its own. No message is kept. */
export const FAILED = 'todofy.failed';
export const TRACEPARENT = 'traceparent';

const STEP_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
/** An opaque ID. Anything else, an address or a title above all, is left out. */
const WORK_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{7,79}$/;
const CONTEXT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const NO_TRACE = /^0*$/;

let tracer: Tracer | null = null;

/** Called once by the entry module (`./worker`); a test passes its own. */
export function install(next: Tracer | null): void {
  tracer = next;
}

function active(): Span | undefined {
  try {
    return tracer?.getActiveSpan();
  } catch {
    return undefined;
  }
}

function mark(span: Span | undefined, name: string, work: readonly string[]): void {
  try {
    if (STEP_NAME.test(name)) span?.setAttribute(STEP, name);
    const ids = work.filter((id) => WORK_ID.test(id));
    if (ids.length > 0) span?.setAttribute(WORK, ids.join(','));
  } catch {
    // A span that refuses an attribute is less detailed, nothing more.
  }
}

function markFailed(span: Span | undefined): void {
  try {
    span?.setAttribute(FAILED, 'true');
  } catch {
    // As in `mark`.
  }
}

/** Runs `run` once with its error, thrown or rejected, noted on the span and passed on. */
function watched<T>(span: Span | undefined, run: () => T): T {
  const failed = (error: unknown): never => {
    markFailed(span);
    throw error;
  };
  try {
    const result = run();
    return result instanceof Promise ? (result.catch(failed) as T) : result;
  } catch (error) {
    return failed(error);
  }
}

/**
 * Runs one step of the work the IDs stand for in a span of its own, and returns what it returns. A step that learns
 * another ID of the same work (a mail's event) calls `step` again inside with both.
 */
export function step<T>(name: string, work: readonly string[], run: () => T): T {
  const current = tracer;
  if (current === null) return run();
  let entered = false as boolean;
  const once = (span?: Span): T => {
    entered = true;
    mark(span, name, work);
    return watched(span, run);
  };
  try {
    return current.enterSpan(name, once);
  } catch (error) {
    // The step's own error is the caller's; a tracer that failed before the step began must not stop it.
    if (entered) throw error;
    return once();
  }
}

/** Adds the current span's context to a request that leaves the platform's own calls: another host, the VPS. */
export function inject(headers: Headers): void {
  try {
    const context = active()?.spanContext();
    if (context === undefined || NO_TRACE.test(context.traceId) || NO_TRACE.test(context.spanId)) return;
    headers.set(TRACEPARENT, `00-${context.traceId}-${context.spanId}-01`);
  } catch {
    // The request goes out without it.
  }
}

/** `inject` around each attempt of a call to another platform: `outbound(…, { send: carry })` (@ziyixi/worker-kit). */
export function carry(request: Request, call: (request: Request) => Promise<Response>): Promise<Response> {
  const headers = new Headers(request.headers);
  inject(headers);
  return call(new Request(request, { headers }));
}

/**
 * Links the current span to the caller's. The runtime starts a new trace for every request from outside, so the
 * caller becomes a link, never a parent. Call it after the request is authenticated.
 */
export function extract(headers: Headers): void {
  try {
    const parts = CONTEXT.exec(headers.get(TRACEPARENT) ?? '');
    const [, traceId, spanId, flags] = parts ?? [];
    if (!traceId || !spanId || !flags || NO_TRACE.test(traceId) || NO_TRACE.test(spanId)) return;
    active()?.addLink?.({ context: { traceId, spanId, traceFlags: Number.parseInt(flags, 16) } });
  } catch {
    // The two traces stay separate.
  }
}

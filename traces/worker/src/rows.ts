/**
 * The rows an export becomes (store.ts): each trace's spans as one JSON text, a row for every request in it, and the
 * IDs that join its traces to others. An archived day holds the spans only and goes through here again.
 */
import type { Span } from './otlp.ts';

/** One export's spans of one trace. */
export interface Chunk {
  readonly trace: string;
  /** The export's own ID: a repeated delivery has the same and changes nothing. */
  readonly id: string;
  readonly spans: readonly Span[];
}

/** A named step, or a run a service started for a reason of its own that names none. */
export interface RequestRow {
  readonly trace: string;
  readonly span: string;
  readonly start: number;
  readonly ms: number;
  readonly service: string;
  readonly entry: string;
  readonly name: string;
  readonly step: boolean;
  readonly failed: boolean;
  /** The other failed spans of its trace, as far as they have come. */
  readonly errors: number;
  readonly keys: readonly string[];
}

export function chunksOf(spans: readonly Span[], exportId: string): Chunk[] {
  return [...Map.groupBy(spans, (span) => span.trace)].map(([trace, own]) => ({ trace, id: exportId, spans: own }));
}

/** What joins a span's trace to others: the IDs its step names, and the caller's trace it links to. */
const keysOf = (span: Span): string[] => [...span.work, ...span.links.map((trace) => `trace:${trace}`)];

export function joinKeys({ spans }: Chunk): string[] {
  return [...new Set(spans.flatMap(keysOf))];
}

/** What a span says of the run it belongs to. */
export type Told = Pick<Span, 'service' | 'step' | 'failed'>;

/**
 * The spans that are a request of their own: every named step, and a run without one. A run and the step its service took
 * inside it are one thing to a reader, unless only the run failed. A run ends last, so its step may have come in an
 * `earlier` export.
 */
export function requestSpans(spans: readonly Span[], earlier: readonly Told[] = []): readonly Span[] {
  const named = [...earlier, ...spans].filter((span) => span.step !== '');
  const told = (run: Span) => named.some((step) => step.service === run.service && (step.failed || !run.failed));
  return spans.filter((span) => span.step !== '' || (span.parent === '' && !told(span)));
}

export function requestsOf({ trace, spans }: Chunk, earlier: readonly Told[]): RequestRow[] {
  const failures = [...earlier, ...spans].filter((span) => span.failed).length;
  return requestSpans(spans, earlier).map((span) => ({
    trace,
    span: span.id,
    start: span.start,
    ms: span.ms,
    service: span.service,
    entry: span.entry,
    name: span.step || span.name,
    step: span.step !== '',
    failed: span.failed,
    errors: failures - (span.failed ? 1 : 0),
    keys: keysOf(span),
  }));
}

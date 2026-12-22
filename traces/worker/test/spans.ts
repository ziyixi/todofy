/** OTLP exports as the platform writes them, with the content that must never be kept. Invented values only. */
export const hexId = (seed: number, digits: number): string => seed.toString(16).padStart(digits, '0');
export const traceId = (seed: number): string => hexId(seed, 32);

export interface SpanInput {
  readonly trace: number;
  readonly id: number;
  readonly parent?: number;
  readonly name?: string;
  /** Epoch milliseconds. */
  readonly start: number;
  readonly ms?: number;
  readonly error?: boolean;
  readonly attributes?: Readonly<Record<string, string | number>>;
  readonly links?: readonly number[];
}

const nanos = (ms: number): string => `${String(Math.round(ms * 1000))}000`;
const attributes = (values: Readonly<Record<string, string | number>>) =>
  Object.entries(values).map(([key, value]) => ({
    key,
    value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
  }));

export function otlpSpan(span: SpanInput) {
  return {
    traceId: traceId(span.trace),
    spanId: hexId(span.id, 16),
    ...(span.parent === undefined ? {} : { parentSpanId: hexId(span.parent, 16) }),
    name: span.name ?? 'fetch',
    startTimeUnixNano: nanos(span.start),
    endTimeUnixNano: nanos(span.start + (span.ms ?? 10)),
    attributes: attributes(span.attributes ?? {}),
    ...(span.links === undefined
      ? {}
      : { links: span.links.map((trace) => ({ traceId: traceId(trace), spanId: hexId(1, 16) })) }),
    ...(span.error === true ? { status: { code: 2, message: 'a private message' } } : {}),
  };
}

export function otlpExport(service: string, spans: readonly SpanInput[]) {
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ 'service.name': service, 'cloud.region': 'somewhere' }) },
        scopeSpans: [{ scope: { name: 'runtime' }, spans: spans.map(otlpSpan) }],
      },
    ],
  };
}

/** A named step's attributes. */
export const stepOf = (name: string, ...work: string[]) => ({ 'todofy.step': name, 'todofy.work': work.join(',') });

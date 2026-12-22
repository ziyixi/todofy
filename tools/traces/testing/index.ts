/**
 * The trace store as the fault tests of a VPS service see it: it takes OTLP exports and keeps their spans. A service
 * sends them five seconds after they end and when it stops, so a test reads them after `service.stop()`.
 *
 *   import { fakeTraces } from '@ziyixi/service-test/traces';
 *   const traces = fakeTraces(mockRoute);
 *   expectCall(traces.exports).willRepeatedly(blackhole());
 */
import { onCall, reply, type MockMethod, type RawReply, type RawRequest } from '@ziyixi/service-test';

type Route = MockMethod<RawRequest, RawReply>;

/** One finished span, as OTLP writes it. */
export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly attributes?: readonly { readonly key: string; readonly value: { readonly stringValue?: string } }[];
  /** Present when the work failed. */
  readonly status?: { readonly code: number };
}

interface Export {
  readonly resourceSpans: readonly { readonly scopeSpans: readonly { readonly spans: readonly Span[] }[] }[];
}

export interface FakeTraces {
  /** Every span it was sent. */
  readonly spans: readonly Span[];
  /** Every export's text, to assert what must not leave the service. */
  readonly bodies: readonly string[];
  readonly exports: Route;
}

/** The IDs of the piece of work a step belongs to. */
export const workOf = (span: Span | undefined): string[] =>
  span?.attributes?.find(({ key }) => key === 'todofy.work')?.value.stringValue?.split(',') ?? [];

export function fakeTraces(
  mockRoute: (id: string, method: string, path: string) => Route,
  dependency = 'traces',
): FakeTraces {
  const spans: Span[] = [];
  const bodies: string[] = [];
  const exports = mockRoute(dependency, 'POST', '/v1/traces');
  onCall(exports).willByDefault(
    reply<RawRequest, RawReply>(({ body }) => {
      const text = Buffer.from(body).toString();
      bodies.push(text);
      const { resourceSpans } = JSON.parse(text) as Export;
      spans.push(...resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap((scope) => scope.spans)));
      return { headers: { 'content-type': 'application/json' }, body: '{}' };
    }),
  );
  return { spans, bodies, exports };
}

/**
 * The page 请求 (src/requests.ts, src/api.ts): what the trace store's TracesApi answers, read with the contract's rules
 * and passed on. The routes, Access and errors around it are http.test.ts's. Invented services and steps.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import {
  GetRequestsViewRequestSchema,
  GetRequestTraceRequestSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { RequestsViewSchema, RequestTraceSchema } from '@ziyixi/proto/dashboard/ui/v1/requests_view_pb';
import { PreEncoded } from '@ziyixi/proto/http-transcoder';
import { describe, expect, it, vi } from 'vitest';
import { type ApiContext, handlers } from '../src/api.ts';
import type { Env } from '../src/env.ts';
import { expectWire } from './wire-conformance.ts';

const TRACE = 'a'.repeat(32);
const FROM = '2026-10-01T07:00:00.000Z';
const TO = '2026-10-02T07:00:00.000Z';
const REQUEST = {
  trace_id: TRACE,
  work: 1,
  service: 'mail-hero',
  entry: '',
  name: 'mail.parse',
  step: true,
  start_time: '2026-10-01T08:00:00.000Z',
  duration_ms: 26.5,
  failed: false,
  failed_call_count: 0,
};
const DAYS = { days: [{ day: '2026-10-01', request_count: 1, failed_count: 0, archived: true }] };
const SUMMARY = {
  start_time: FROM,
  end_time: TO,
  services: [
    {
      service: 'mail-hero',
      request_count: 1,
      step_count: 1,
      failed_count: 0,
      median_ms: 26.5,
      p95_ms: 26.5,
      max_ms: 26.5,
      hourly_counts: [0, 1],
      hourly_failed_counts: [0, 0],
    },
  ],
};
const SPAN = {
  depth: 0,
  service: 'mail-hero',
  entry: '',
  name: 'mail.parse',
  step: true,
  target: '',
  start_ms: 0,
  duration_ms: 26.5,
  failed: false,
  http_status: 0,
};
const WORK = { steps: [{ spans: [SPAN] }], cut: false };

const store = () => ({
  listDays: vi.fn(() => Promise.resolve<unknown>(DAYS)),
  summarizeRequests: vi.fn<(asked: unknown) => Promise<unknown>>(() => Promise.resolve(SUMMARY)),
  listRequests: vi.fn<(asked: unknown) => Promise<unknown>>(() => Promise.resolve({ requests: [REQUEST] })),
  getWork: vi.fn<(asked: unknown) => Promise<unknown>>(() => Promise.resolve(WORK)),
});

/** A request's context whose Worker has `traces` as its binding, and nothing else: HomeState is never asked. */
const context = (traces: unknown): ApiContext => ({
  request: new Request('https://home.example.com/api/v1/view'),
  env: { TRACES: traces } as unknown as Env,
  requestId: '0123456789abcdef',
  now: 0,
});

async function bodyOf(answer: unknown): Promise<unknown> {
  const encoded = await (answer as Promise<unknown>);
  if (!(encoded instanceof PreEncoded)) throw new Error('not a pre-encoded answer');
  return JSON.parse(String(encoded.body)) as unknown;
}

const viewOf = (traces: unknown, times: { startTime?: string; endTime?: string } = {}) =>
  handlers.getRequestsView(
    create(GetRequestsViewRequestSchema, {
      name: 'requestsView',
      ...(times.startTime === undefined ? {} : { startTime: timestampFromMs(Date.parse(times.startTime)) }),
      ...(times.endTime === undefined ? {} : { endTime: timestampFromMs(Date.parse(times.endTime)) }),
    }),
    context(traces),
  );
const traceOf = (traces: unknown, start?: string) =>
  handlers.getRequestTrace(
    create(GetRequestTraceRequestSchema, {
      name: `requestTraces/${TRACE}`,
      ...(start === undefined ? {} : { startTime: timestampFromMs(Date.parse(start)) }),
    }),
    context(traces),
  );

describe('the requests of a stretch of time', () => {
  it('are counted and listed by the trace store, and passed on as the IDL writes them', async () => {
    const traces = store();
    const view = await bodyOf(viewOf(traces, { startTime: FROM, endTime: TO }));
    const { entry: _none, ...request } = REQUEST;
    const list = { requests: [{ ...request, start_time: '2026-10-01T08:00:00Z' }] };
    expect(view).toEqual({
      name: 'requestsView',
      days: DAYS,
      summary: { ...SUMMARY, start_time: '2026-10-01T07:00:00Z', end_time: '2026-10-02T07:00:00Z' },
      steps: list,
      slowest: list,
      failed: list,
    });
    expectWire(RequestsViewSchema, view);
    const asked = { start_time: FROM, end_time: TO };
    expect(traces.summarizeRequests.mock.calls).toEqual([[asked]]);
    expect(traces.listRequests.mock.calls).toEqual([
      [{ ...asked, steps_only: true, limit: 500 }],
      [{ ...asked, order: 'slowest', limit: 60 }],
      [{ ...asked, failed_only: true, limit: 60 }],
    ]);
  });

  it('are the last 24 hours when the page names no time', async () => {
    const traces = store();
    await viewOf(traces);
    expect(traces.summarizeRequests.mock.calls).toEqual([[{}]]);
  });
});

describe('one piece of work', () => {
  it('is read by the ID of any of its traces, with the time an older one needs', async () => {
    const traces = store();
    const trace = await bodyOf(traceOf(traces));
    const { entry: _entry, target: _target, http_status: _status, ...span } = SPAN;
    expect(trace).toEqual({ name: `requestTraces/${TRACE}`, work: { steps: [{ spans: [span] }], cut: false } });
    expectWire(RequestTraceSchema, trace);
    await traceOf(traces, FROM);
    expect(traces.getWork.mock.calls).toEqual([[{ trace_id: TRACE }], [{ trace_id: TRACE, start_time: FROM }]]);
  });
});

describe('a trace store', () => {
  it('that is absent, fails or breaks the contract is UNAVAILABLE', async () => {
    const answers = [
      undefined,
      { ...store(), listDays: () => Promise.reject(new Error('a detail that stays inside')) },
      { ...store(), listRequests: () => Promise.resolve({ requests: 'none' }) },
    ];
    for (const traces of answers) {
      await expect(viewOf(traces)).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
      await expect(viewOf(traces)).rejects.not.toThrow(/stays inside/);
    }
  });

  it('is believed when it refuses', async () => {
    const refusing = (code: string) => {
      const refuse = () => Promise.reject(new Error(code));
      return { ...store(), summarizeRequests: refuse, getWork: refuse };
    };
    await expect(viewOf(refusing('invalid_input'))).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
    await expect(traceOf(refusing('not_found'))).rejects.toMatchObject({ reason: 'NOT_FOUND' });
  });
});

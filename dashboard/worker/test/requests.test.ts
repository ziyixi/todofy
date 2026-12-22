/**
 * The page 请求追踪 (src/requests.ts, src/api.ts): what the trace store's TracesApi answers, read with the contract's rules
 * and passed on. The routes, Access and errors around it are http.test.ts's. Invented services and steps.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import {
  GetRequestCountsRequestSchema,
  GetRequestWorkRequestSchema,
  ListRequestsRequestSchema,
  ListRequestsResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { RequestCountsSchema, RequestWorkSchema } from '@ziyixi/proto/dashboard/ui/v1/requests_pb';
import { PreEncoded } from '@ziyixi/proto/http-transcoder';
import { DurationBand } from '@ziyixi/proto/traces/query/v2/traces_query_service_pb';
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
const COUNTS = {
  hours_start_time: FROM,
  hourly_counts: [0, 3],
  hourly_failed_counts: [0, 1],
  services: [{ service: 'mail-hero', request_count: 3, failed_count: 1, max_ms: 26.5 }],
  names: [{ name: 'mail.parse', step: true, request_count: 3, failed_count: 1, max_ms: 26.5 }],
  durations: [{ duration: 'under_100_ms', request_count: 3, failed_count: 1 }],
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

const PAGE = { requests: [REQUEST], next_page_token: '2026-10-01' };

const store = () => ({
  countRequests: vi.fn<(asked: unknown) => Promise<unknown>>(() => Promise.resolve(COUNTS)),
  listRequests: vi.fn<(asked: unknown) => Promise<unknown>>(() => Promise.resolve(PAGE)),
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

const time = (text: string) => timestampFromMs(Date.parse(text));
/** Every condition the page can set, and as the store is asked for it. */
const SELECTOR = {
  startTime: time(FROM),
  endTime: time(TO),
  service: 'mail-hero',
  operation: 'mail.parse',
  failedOnly: true,
  duration: DurationBand.UNDER_100_MS,
};
const ASKED = {
  start_time: '2026-10-01T07:00:00Z',
  end_time: '2026-10-02T07:00:00Z',
  service: 'mail-hero',
  operation: 'mail.parse',
  failed_only: true,
  duration: 'under_100_ms',
};

const countsOf = (traces: unknown, selector?: typeof SELECTOR) =>
  handlers.getRequestCounts(
    create(GetRequestCountsRequestSchema, { name: 'requestCounts', ...(selector === undefined ? {} : { selector }) }),
    context(traces),
  );
const pageOf = (traces: unknown, page: { pageSize?: number; pageToken?: string; selector?: typeof SELECTOR } = {}) =>
  handlers.listRequests(create(ListRequestsRequestSchema, page), context(traces));
const workOf = (traces: unknown, start?: string) =>
  handlers.getRequestWork(
    create(GetRequestWorkRequestSchema, {
      name: `requestWorks/${TRACE}`,
      ...(start === undefined ? {} : { startTime: time(start) }),
    }),
    context(traces),
  );

describe('the counts of requests', () => {
  it('are the trace store’s under the conditions of the page, passed on as the IDL writes them', async () => {
    const traces = store();
    const view = await bodyOf(countsOf(traces, SELECTOR));
    expect(view).toEqual({ name: 'requestCounts', counts: { ...COUNTS, hours_start_time: '2026-10-01T07:00:00Z' } });
    expectWire(RequestCountsSchema, view);
    await countsOf(traces);
    expect(traces.countRequests.mock.calls).toEqual([[{ selector: ASKED }], [{}]]);
  });
});

describe('the requests', () => {
  it('are a page of the store’s, fifty without a size and two hundred at the most', async () => {
    const traces = store();
    const page = await bodyOf(pageOf(traces, { selector: SELECTOR, pageToken: '2026-10-02' }));
    const { entry: _none, ...request } = REQUEST;
    expect(page).toEqual({ ...PAGE, requests: [{ ...request, start_time: '2026-10-01T08:00:00Z' }] });
    expectWire(ListRequestsResponseSchema, page);
    await pageOf(traces, { pageSize: 1000 });
    expect(traces.listRequests.mock.calls).toEqual([
      [{ selector: ASKED, page_size: 50, page_token: '2026-10-02' }],
      [{ page_size: 200, page_token: '' }],
    ]);
    await expect(pageOf(traces, { pageSize: -1 })).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
  });
});

describe('one piece of work', () => {
  it('is read by the ID of any of its traces, with the time an older one needs', async () => {
    const traces = store();
    const work = await bodyOf(workOf(traces));
    const { entry: _entry, target: _target, http_status: _status, ...span } = SPAN;
    expect(work).toEqual({ name: `requestWorks/${TRACE}`, work: { steps: [{ spans: [span] }], cut: false } });
    expectWire(RequestWorkSchema, work);
    await workOf(traces, FROM);
    expect(traces.getWork.mock.calls).toEqual([[{ trace_id: TRACE }], [{ trace_id: TRACE, start_time: FROM }]]);
  });
});

describe('a trace store', () => {
  it('that is absent, fails or breaks the contract is UNAVAILABLE', async () => {
    const answers = [
      undefined,
      { ...store(), listRequests: () => Promise.reject(new Error('a detail that stays inside')) },
      { ...store(), listRequests: () => Promise.resolve({ requests: 'none' }) },
    ];
    for (const traces of answers) {
      await expect(pageOf(traces)).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
      await expect(pageOf(traces)).rejects.not.toThrow(/stays inside/);
    }
  });

  it('is believed when it refuses', async () => {
    const refusing = (code: string) => {
      const refuse = () => Promise.reject(new Error(code));
      return { ...store(), countRequests: refuse, getWork: refuse };
    };
    await expect(countsOf(refusing('invalid_input'))).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
    await expect(workOf(refusing('not_found'))).rejects.toMatchObject({ reason: 'NOT_FOUND' });
  });
});

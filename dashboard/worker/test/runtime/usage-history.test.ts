/**
 * Home's usage history through the real Worker in workerd (src/usage-history.ts, docs/design.md §20): a day written
 * when the first tick of the next UTC day reads the usage again, GetUsageHistory's answer (the complete days, today so
 * far, the first day held), the owner's windows (AddUsageWindow, EndUsageWindow: a request_id answered once, a storage
 * row or an amount for every line refused, at most eight open), the readUsage read with its forecasts, and Origin and
 * CSRF on both new mutations. Owner requests carry the pinned DEV_NOW; synthetic values only.
 */
import { ReadUsageResponseSchema } from '@ziyixi/proto/dashboard/mcp/v1/home_service_pb';
import type { ReadUsageResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import {
  AddUsageWindowResponseSchema,
  EndUsageWindowResponseSchema,
  UsageHistorySchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type {
  AddUsageWindowResponse,
  EndUsageWindowResponse,
  UsageHistory,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { afterEach, expect, it } from 'vitest';
import { expectWire } from '../wire-conformance.ts';
import { startFlows, type FlowHarness } from './flows.ts';

/** The owner's instant: 01:00 UTC the day after the synthetic day the ticks read. */
const DAY = '2030-01-01';
const OWNER_NOW = '2030-01-02T01:00:00.000Z';
const HOUR = 3_600_000;

const harnesses: FlowHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

let ids = 0;
const request = (): string => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

async function start(): Promise<FlowHarness> {
  const home = await startFlows({
    bindings: { CANARY_ENABLED: 'false', DEV_NOW: OWNER_NOW },
    usage: { workersRequests: 1600, doRequests: 700 },
  });
  harnesses.push(home);
  return home;
}

async function answer<T>(response: Response, schema: DescMessage): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(expectWire(schema, text)) as T;
}

async function refusal(response: Response): Promise<{ status: number; reason: string | undefined }> {
  const status = parseStatus(response.status, await response.json());
  return { status: response.status, reason: status?.reason };
}

it("writes a day when the next day's first tick reads again, and answers its days, today so far and the first day held", async () => {
  const home = await start();
  await home.tick(`${DAY}T23:30:00Z`);
  // Nothing before the day is over.
  const before = await answer<UsageHistory>(
    await home.fetch('/api/v1/usageHistory?quota=workers_requests&days=7'),
    UsageHistorySchema,
  );
  expect(before.first_day).toBeNull();
  await home.tick('2030-01-02T00:00:00Z');
  const history = await answer<UsageHistory>(
    await home.fetch('/api/v1/usageHistory?quota=workers_requests&days=7'),
    UsageHistorySchema,
  );
  expect(history).toMatchObject({
    name: 'usageHistory',
    quota: 'workers_requests',
    first_day: DAY,
    plan: 'free',
    windows: [],
    anomalies: [],
    forecasts: [],
  });
  expect(history.days[0]).toMatchObject({
    day: DAY,
    used: 1600,
    baseline: null,
    high: false,
    explained: false,
    partial: false,
    top: [
      { app: 'mail-hero', name: null, value: 1200 },
      { app: 'todofy', name: null, value: 400 },
    ],
  });
  expect(history.days.at(-1)).toMatchObject({ day: '2030-01-02', partial: true });
  // The default line is Durable Object requests; a storage row has no history.
  expect((await answer<UsageHistory>(await home.fetch('/api/v1/usageHistory'), UsageHistorySchema)).quota).toBe(
    'do_requests',
  );
  expect(await refusal(await home.fetch('/api/v1/usageHistory?quota=r2_storage'))).toMatchObject({
    status: 400,
    reason: 'BAD_REQUEST',
  });
});

it("registers the owner's window once per request_id, ends it, and refuses one out of bounds or past eight open", async () => {
  const home = await start();
  const owner = Date.parse(OWNER_NOW);
  const window = {
    name: 'usageHistory',
    quota: 'do_requests',
    starts_at: new Date(owner - HOUR).toISOString(),
    ends_at: new Date(owner + 6 * HOUR).toISOString(),
    expected_extra: 5000,
  };
  const id = request();
  const added = await answer<AddUsageWindowResponse>(
    await home.post('/api/v1/usageHistory:addUsageWindow', { ...window, request_id: id }),
    AddUsageWindowResponseSchema,
  );
  expect(added.window).toMatchObject({
    quota: 'do_requests',
    expected_extra: 5000,
    via: 'owner_home',
    open: true,
    created_at: OWNER_NOW,
  });
  // The same request answers the same window; the history lists it.
  expect(
    await answer(
      await home.post('/api/v1/usageHistory:addUsageWindow', { ...window, request_id: id }),
      AddUsageWindowResponseSchema,
    ),
  ).toEqual(added);
  expect((await answer<UsageHistory>(await home.fetch('/api/v1/usageHistory'), UsageHistorySchema)).windows).toEqual([
    added.window,
  ]);
  // An amount for every line, a storage row and one longer than fourteen days are refused.
  expect(
    await refusal(
      await home.post('/api/v1/usageHistory:addUsageWindow', { ...window, quota: undefined, request_id: request() }),
    ),
  ).toMatchObject({ status: 400, reason: 'BAD_REQUEST' });
  expect(
    await refusal(
      await home.post('/api/v1/usageHistory:addUsageWindow', { ...window, quota: 'r2_storage', request_id: request() }),
    ),
  ).toMatchObject({ status: 400, reason: 'BAD_REQUEST' });
  expect(
    await refusal(
      await home.post('/api/v1/usageHistory:addUsageWindow', {
        ...window,
        ends_at: new Date(owner + 15 * 24 * HOUR).toISOString(),
        request_id: request(),
      }),
    ),
  ).toMatchObject({ status: 400, reason: 'BAD_REQUEST' });
  // Ended now, its amount cut to the hour it lasted; then it is not found.
  const ended = await answer<EndUsageWindowResponse>(
    await home.post(`/api/v1/${added.window.name}:end`, { request_id: request() }),
    EndUsageWindowResponseSchema,
  );
  expect(ended.window).toMatchObject({ ends_at: OWNER_NOW, expected_extra: 714.3, open: false });
  expect(await refusal(await home.post(`/api/v1/${added.window.name}:end`, { request_id: request() }))).toMatchObject({
    status: 404,
    reason: 'NOT_FOUND',
  });
  // Eight open or to come at most.
  for (let k = 0; k < 8; k++) {
    await answer(
      await home.post('/api/v1/usageHistory:addUsageWindow', {
        ...window,
        quota: undefined,
        expected_extra: undefined,
        request_id: request(),
      }),
      AddUsageWindowResponseSchema,
    );
  }
  expect(
    await refusal(await home.post('/api/v1/usageHistory:addUsageWindow', { ...window, request_id: request() })),
  ).toMatchObject({ status: 400, reason: 'USAGE_WINDOW_LIMIT' });
});

it('checks Origin and the CSRF header on both window writes before reading their body', async () => {
  const home = await start();
  for (const path of ['/api/v1/usageHistory:addUsageWindow', '/api/v1/usageWindows/w-synthetic:end']) {
    const bare = await home.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await refusal(bare), path).toMatchObject({ status: 403, reason: 'CSRF_FAILED' });
    const foreign = await home.fetch(path, {
      method: 'POST',
      headers: { origin: 'https://elsewhere.example.com', 'x-csrf-token': '1', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await refusal(foreign), path).toMatchObject({ status: 403, reason: 'CSRF_FAILED' });
  }
  // A write without its request_id is refused.
  expect(await refusal(await home.post('/api/v1/usageWindows/w-synthetic:end', {}))).toMatchObject({
    status: 400,
    reason: 'BAD_REQUEST',
  });
});

it('adds the forecasts the last tick computed today to the private usage read, and none on a later day', async () => {
  const home = await startFlows({
    bindings: { CANARY_ENABLED: 'false', DEV_NOW: '2030-01-04T01:00:00.000Z' },
    usage: { r2Ops: [{ actionType: 'PutObject', bucketName: 'synthetic-bucket', requests: 3000 }] },
  });
  harnesses.push(home);
  // Three complete days, the first of them the month's first (its total is the day's), then the next day's first tick.
  for (const at of ['2030-01-01T23:30:00Z', '2030-01-02T23:30:00Z', '2030-01-03T23:30:00Z', '2030-01-04T00:00:00Z'])
    await home.tick(at);
  const namespace = await home.mf.getDurableObjectNamespace('HOME', 'home');
  const stub = namespace.get(namespace.idFromName('home-v1')) as unknown as {
    readUsage(at: number): Promise<ReadUsageResponse>;
  };
  const result = await stub.readUsage(Date.parse('2030-01-04T01:00:00Z'));
  expectWire(ReadUsageResponseSchema, result);
  expect(result.forecasts?.find((forecast) => forecast.quota === 'r2_class_a')).toMatchObject({
    rate_days: 3,
    rate: 1000,
    runs_out: false,
    period_end: '2030-01-31',
  });
  expect((await stub.readUsage(Date.parse('2030-01-05T01:00:00Z'))).forecasts ?? []).toEqual([]);
});

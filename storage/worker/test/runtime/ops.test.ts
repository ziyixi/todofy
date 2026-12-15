/**
 * Storage's Ops entrypoint (src/ops.ts) through a real service binding in workerd, as Home will call it, and the quota
 * (src/quota.ts) through the real application routes: the status with its counters and signals, the scan_sizes run
 * from start to end with its idempotency and refusals (on an empty store too), the running totals of creates,
 * replacements and batches, and the tier-B refusal at the quota while tier A writes on. Fake Dropbox only.
 */
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { HASH, harness, type OpsAnswer } from './harness.ts';

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

const day = new Date().toISOString().slice(0, 10);
const run = (suffix: string, extra: Record<string, unknown> = {}) => ({
  run_id: `op-${day}-${suffix}`,
  op: 'scan_sizes',
  target: null,
  until: null,
  reason: 'scan_stale',
  via: 'agent',
  ...extra,
});

// The caller names the answer's type, as the schema reads it.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function value<T>(answer: OpsAnswer, schema: typeof OpsStatusSchema | typeof OpRunSchema): T {
  if (!('ok' in answer)) throw new Error('rejected: ' + answer.error);
  // The contract's rules, strictly: what Home reads.
  fromWire(schema, answer.ok as never, { strict: true });
  return answer.ok as T;
}

it('answers ops-v1 status and runs scan_sizes once a UTC day from the Alarm, which sets the namespace totals', async () => {
  current = await harness();
  const unavailable = value<wire.OpsStatus>(await current.ops('status'), OpsStatusSchema);
  expect(unavailable).toMatchObject({
    app: 'storage',
    health: 'degraded',
    capabilities: ['op_catalog'],
    counters: { total_bytes: 0, namespace_count: 0 },
  });
  expect(unavailable.signals.map((signal) => signal.code)).toEqual(['provider_not_connected']);
  expect(
    await current.ops('setGuard', {
      level: 'shed',
      reason: 'synthetic',
      until: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  ).toEqual({ error: 'invalid_input' });
  expect(value<catalog.OpRun>(await current.ops('runOp', run('00000001')), OpRunSchema)).toMatchObject({
    state: 'refused',
    code: 'not_configured',
  });

  await current.connect();
  for (let index = 0; index < 30; index++)
    current.provider.files.set(`/namespaces/sample/part-${String(index)}`, {
      bytes: new Uint8Array(100),
      revision: 'rq' + String(index),
    });
  current.provider.files.set('/namespaces/home/state.bin', { bytes: new Uint8Array(7), revision: 'rh' });
  // Never scanned: the totals are not known yet.
  expect(value<wire.OpsStatus>(await current.ops('status'), OpsStatusSchema).signals).toEqual([
    { code: 'scan_stale', severity: 'warning', metrics: { has_scan: 0 } },
  ]);

  const started = value<catalog.OpRun>(await current.ops('runOp', run('00000002')), OpRunSchema);
  expect(started).toMatchObject({
    run_id: `op-${day}-00000002`,
    op: 'scan_sizes',
    state: 'running',
    code: null,
    finished_at: null,
  });
  // The same run_id answers the same run; another input is refused, and so is a second run this UTC day.
  expect(value<catalog.OpRun>(await current.ops('runOp', run('00000002')), OpRunSchema)).toMatchObject({
    started_at: started.started_at,
  });
  expect(
    value<catalog.OpRun>(await current.ops('runOp', run('00000002', { via: 'owner_home' })), OpRunSchema),
  ).toMatchObject({ state: 'refused', code: 'run_id_reused' });
  expect(value<catalog.OpRun>(await current.ops('runOp', run('00000003')), OpRunSchema)).toMatchObject({
    state: 'refused',
    code: 'daily_cap',
  });
  expect(
    value<catalog.OpRun>(await current.ops('runOp', run('00000004', { target: 'sample' })), OpRunSchema),
  ).toMatchObject({ state: 'refused', code: 'invalid_argument' });
  expect(await current.ops('runOp', { ...run('00000005'), via: 'someone' })).toEqual({ error: 'invalid_input' });
  expect(await current.ops('getOpRun', `op-${day}-99999999`)).toEqual({ error: 'not_found' });
  expect(await current.ops('getOpRun', 'Not a run')).toEqual({ error: 'invalid_input' });
  let ended: catalog.OpRun = started;
  for (let attempt = 0; attempt < 100 && ended.state === 'running'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ended = value<catalog.OpRun>(await current.ops('getOpRun', started.run_id), OpRunSchema);
  }
  expect(ended).toMatchObject({
    state: 'succeeded',
    code: null,
    counters: { objects: 31, bytes: 3007, pages: 1, namespaces: 2 },
  });
  const status = value<wire.OpsStatus>(await current.ops('status'), OpsStatusSchema);
  expect(status).toMatchObject({
    health: 'ok',
    signals: [],
    counters: { total_bytes: 3007, tier_a_bytes: 0, tier_b_bytes: 3007, namespace_count: 2, quota_limit_bytes: 500e9 },
  });
  // Nothing was written, moved or deleted.
  expect(current.provider.calls.filter((call) => !call.path.startsWith('/2/files/list_folder'))).toEqual([]);
}, 120_000);

it('clears scan_stale once a scan succeeds on a store no namespace has written to yet', async () => {
  current = await harness();
  await current.connect();
  expect(value<wire.OpsStatus>(await current.ops('status'), OpsStatusSchema).signals).toEqual([
    { code: 'scan_stale', severity: 'warning', metrics: { has_scan: 0 } },
  ]);
  const started = value<catalog.OpRun>(await current.ops('runOp', run('00000006')), OpRunSchema);
  let ended: catalog.OpRun = started;
  for (let attempt = 0; attempt < 100 && ended.state === 'running'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ended = value<catalog.OpRun>(await current.ops('getOpRun', started.run_id), OpRunSchema);
  }
  expect(ended).toMatchObject({ state: 'succeeded', code: null, counters: { objects: 0, bytes: 0, namespaces: 0 } });
  expect(value<wire.OpsStatus>(await current.ops('status'), OpsStatusSchema)).toMatchObject({
    health: 'ok',
    signals: [],
    counters: { total_bytes: 0, namespace_count: 0 },
  });
}, 120_000);

it('adds each write to its namespace and refuses tier-B writes at the quota while tier A writes on', async () => {
  current = await harness();
  await current.connect();
  const sample = await current.client('sample');
  const home = await current.client('home');
  const reader = await current.client('home', 'read_only');
  const put = async (
    key: string,
    token: string,
    bytes: Uint8Array,
    condition: Record<string, string> = { 'if-none-match': '*' },
  ) =>
    current?.machine('content?key=' + key, token, {
      method: 'PUT',
      body: bytes,
      headers: { 'content-length': String(bytes.byteLength), ...condition },
    });
  const quota = async () =>
    (
      await (
        await current?.owner('overview')
      )?.json<{
        quota: {
          used_bytes?: number;
          state: string;
          namespaces: { name: string; tier: string; used_bytes?: number }[];
        };
      }>()
    )?.quota;

  expect((await put('a.bin', sample.api_key, new Uint8Array(400)))?.status).toBe(200);
  const head = await put('head.json', home.api_key, new Uint8Array(100));
  const revision = (await head?.json<{ revision: string }>())?.revision ?? '';
  // A replacement adds the difference to the revision it replaced.
  expect((await put('head.json', home.api_key, new Uint8Array(60), { 'if-match': revision }))?.status).toBe(200);
  expect((await put('head.json', home.api_key, new Uint8Array(70), { 'if-match': revision }))?.status).toBe(409);
  // A batch adds the objects it created, not the ones it reused.
  const first = new Uint8Array(30).fill(1),
    second = new Uint8Array(20).fill(2);
  const body = new Uint8Array([...first, ...second]);
  const manifest = JSON.stringify({
    objects: [
      { key: 'b/1', size_bytes: 30, content_hash: HASH(first) },
      { key: 'b/2', size_bytes: 20, content_hash: HASH(second) },
    ],
    content_hash: HASH(body),
  });
  const batch = (keys: string) =>
    current?.machine('content', home.api_key, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(body.byteLength),
        'x-storage-batch': keys,
      },
    });
  expect((await batch(manifest))?.status).toBe(200);
  expect((await batch(manifest))?.status).toBe(200);
  expect(await quota()).toMatchObject({ used_bytes: 510, state: 'ok' });

  // The owner sets sample to tier A and lowers the limit to the bytes stored: tier B is refused, tier A writes on.
  expect(
    (await current.owner('namespaces/sample?update_mask=tier', 'PATCH', { name: 'namespaces/sample', tier: 'a' }))
      .status,
  ).toBe(200);
  expect(
    (await current.owner('quota?update_mask=limit_bytes', 'PATCH', { name: 'quota', limit_bytes: 510 })).status,
  ).toBe(200);
  const refused = await put('c.bin', home.api_key, new Uint8Array(1));
  expect(refused?.status).toBe(507);
  const answer = await refused?.json<{ error: { details: { '@type': string; reason?: string }[] } }>();
  expect(
    answer?.error.details.find((detail) => detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo')?.reason,
  ).toBe('QUOTA_EXCEEDED');
  expect((await put('c.bin', reader.api_key, new Uint8Array(1)))?.status).toBe(403);
  expect((await put('more.bin', sample.api_key, new Uint8Array(5)))?.status).toBe(200);
  expect(await quota()).toMatchObject({
    used_bytes: 515,
    state: 'exceeded',
    namespaces: [
      { name: 'namespaces/sample', tier: 'a', used_bytes: 405 },
      { name: 'namespaces/home', tier: 'b', used_bytes: 110 },
    ],
  });
  const status = value<wire.OpsStatus>(await current.ops('status'), OpsStatusSchema);
  expect(status.signals.filter((signal) => signal.code.startsWith('quota'))).toEqual([
    { code: 'quota_exceeded', severity: 'critical', metrics: { used_bytes: 515, limit_bytes: 510 } },
  ]);
  expect(status.counters).toMatchObject({ total_bytes: 515, tier_a_bytes: 405, tier_b_bytes: 110 });
  // Never above 500 GB without a code change.
  expect(
    (await current.owner('quota?update_mask=limit_bytes', 'PATCH', { name: 'quota', limit_bytes: 500e9 + 1 })).status,
  ).toBe(400);
  expect(
    (await current.owner('quota?update_mask=limit_bytes', 'PATCH', { name: 'quota', limit_bytes: 500e9 })).status,
  ).toBe(200);
  expect((await put('c.bin', home.api_key, new Uint8Array(1)))?.status).toBe(200);
}, 120_000);

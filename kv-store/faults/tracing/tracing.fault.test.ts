/** The KV store with its spans sent to the trace store: what they say, and that the store being away changes nothing. */
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { KvStoreService } from '@ziyixi/proto/kvstore/v1/kvstore_pb';
import {
  blackhole,
  expect,
  expectCall,
  reply,
  serviceTest,
  succeeded,
  type RunningService,
} from '@ziyixi/service-test';
import { fakeStorage } from '@ziyixi/service-test/storage';
import { fakeTraces } from '@ziyixi/service-test/traces';

const HEADERS = { authorization: `Bearer ${process.env['KV_TEST_TOKEN'] ?? ''}` };
const BACKUP = ['job', 'kv-store-backup', '--now'];
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const CALLER = 'b7ad6b7169203331';

async function writeAndRead(service: RunningService): Promise<void> {
  const kv = service.client(KvStoreService, { headers: HEADERS, signal: AbortSignal.timeout(2000) });
  await kv.batchPut({ entries: [{ key: 'private-key', valueBase64: 'MQ==' }] });
  expect((await kv.batchGet({ keys: ['private-key'] })).items).toHaveLength(1);
}

serviceTest('one trace holds the caller, the request and its call to Storage', async ({ mockRoute, start }) => {
  const traces = fakeTraces(mockRoute);
  expectCall(mockRoute('storage', 'GET', '/api/storage/v1/content')).willOnce(reply({ body: 'a blob' }));
  const service = await start();
  const digest = createHash('sha256').update('a blob').digest('hex');
  const path = `/api/kv/v1/blobs/${digest}`;
  const headers = { ...HEADERS, 'content-type': 'application/octet-stream' };
  await service.fetch(path, { method: 'PUT', headers, body: 'a blob' });
  await rm(join(service.dataDir, 'blobs'), { recursive: true });
  const traced = { ...HEADERS, traceparent: `00-${TRACE}-${CALLER}-01` };
  expect(await (await service.fetch(path, { headers: traced })).text()).toBe('a blob');
  expect((await service.stop()).code).toBe(0);

  const [call, request, ...others] = traces.spans.filter(({ traceId }) => traceId === TRACE);
  expect(others).toEqual([]);
  expect(call).toMatchObject({ name: 'call.storage', parentSpanId: request?.spanId });
  expect(request).toMatchObject({ name: expect.stringMatching(/^GET\./), parentSpanId: CALLER });
  // The health page is asked for at the start and is no request worth a line.
  expect(traces.spans.map(({ name }) => name).join(' ')).not.toContain('healthz');
  expect(traces.bodies.join('')).not.toContain(digest);
});

serviceTest('a backup is one step with its calls to Storage', async ({ mockRoute, start }) => {
  const traces = fakeTraces(mockRoute);
  fakeStorage(mockRoute);
  const service = await start();
  await writeAndRead(service);
  succeeded(await service.run(BACKUP));
  const step = traces.spans.find(({ name }) => name === 'job.kv-store-backup');
  const calls = traces.spans.filter(({ parentSpanId }) => parentSpanId === step?.spanId);
  expect(calls.length).toBeGreaterThan(0);
  expect(new Set(calls.map(({ name }) => name))).toEqual(new Set(['call.storage']));
  expect(traces.bodies.join('')).not.toContain('private-key');
});

serviceTest('serves, backs up and stops as before while the trace store is silent', async ({ mockRoute, start }) => {
  fakeStorage(mockRoute);
  expectCall(fakeTraces(mockRoute).exports).willRepeatedly(blackhole());
  const service = await start();
  await writeAndRead(service);
  succeeded(await service.run(BACKUP));
  const end = await service.stop();
  expect(end.code).toBe(0);
  expect(end.tookMs).toBeLessThan(5000);
});

serviceTest('serves, backs up and stops as before while the trace store is down', async (context) => {
  fakeStorage(context.mockRoute);
  const service = await context.start();
  await context.takeDown('traces');
  await writeAndRead(service);
  succeeded(await service.run(BACKUP));
  expect((await service.stop()).code).toBe(0);
});

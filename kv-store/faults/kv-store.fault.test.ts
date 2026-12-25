/** The KV store while its disk, its process or Storage fails: the production program, the real proto, a mocked Storage. */
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { KvStoreService } from '@ziyixi/proto/kvstore/v1/kvstore_pb';
import {
  blackhole,
  cutAfter,
  delay,
  expect,
  expectCall,
  reply,
  replyError,
  resetConnection,
  serviceTest,
  type RunningService,
} from '@ziyixi/service-test';

const HEADERS = { authorization: `Bearer ${process.env['KV_TEST_TOKEN'] ?? ''}` };
const CONTENT = '/api/storage/v1/content';
const base64 = (text: string): string => Buffer.from(text).toString('base64');

/** Stores a blob and drops the local copy, as the cache does for a blob Storage holds: the next read asks Storage. */
async function remoteBlob(service: RunningService & { readonly dataDir: string }, bytes: string) {
  const path = `/api/kv/v1/blobs/${createHash('sha256').update(bytes).digest('hex')}`;
  const headers = { ...HEADERS, 'content-type': 'application/octet-stream' };
  expect((await service.fetch(path, { method: 'PUT', headers, body: bytes })).status).toBe(200);
  await rm(join(service.dataDir, 'blobs'), { recursive: true });
  return (init: RequestInit = {}) => service.fetch(path, { headers: HEADERS, ...init });
}

serviceTest('reads a blob the local cache dropped back from Storage, once', async ({ mockRoute, start }) => {
  expectCall(mockRoute('storage', 'GET', CONTENT)).willOnce(reply({ body: 'a blob' }));
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  expect(await (await read()).text()).toBe('a blob');
  expect(await (await read()).text()).toBe('a blob');
});

serviceTest('answers UNAVAILABLE in time while Storage is silent', async ({ mockRoute, start, limits }) => {
  expectCall(mockRoute('storage', 'GET', CONTENT)).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const read = await remoteBlob(service, 'a blob');
  const at = performance.now();
  const answer = await read({ signal: AbortSignal.timeout(5000) });
  expect(answer.status).toBe(503);
  expect(await answer.text()).toContain('STORAGE_UNAVAILABLE');
  // The first second of a limit stays, the rest is shortened.
  expect(performance.now() - at).toBeLessThan(1000 + limits('storage').deadline_ms * 0.02 + 1000);
});

serviceTest('answers UNAVAILABLE at once while Storage is down', async ({ start, takeDown }) => {
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  await takeDown('storage');
  expect((await read({ signal: AbortSignal.timeout(5000) })).status).toBe(503);
});

serviceTest('gets the blob when Storage fails twice and then answers', async ({ mockRoute, start }) => {
  expectCall(mockRoute('storage', 'GET', CONTENT))
    .willOnce(replyError('UNAVAILABLE'))
    .willOnce(resetConnection())
    .willOnce(reply({ body: 'a blob' }));
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  expect(await (await read()).text()).toBe('a blob');
});

serviceTest('stops asking Storage when the caller leaves', async ({ mockRoute, start }) => {
  const content = mockRoute('storage', 'GET', CONTENT);
  expectCall(content).willOnce(blackhole());
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  const leave = new AbortController();
  const waiting = read({ signal: leave.signal }).catch(() => 'left');
  await content.called();
  leave.abort();
  await waiting;
  await content.abandoned();
});

serviceTest('keeps serving records while a blob read waits for Storage', async ({ mockRoute, start }) => {
  const content = mockRoute('storage', 'GET', CONTENT);
  expectCall(content).willRepeatedly(blackhole());
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  const leave = new AbortController();
  const waiting = read({ signal: leave.signal }).catch(() => 'left');
  await content.called();
  const kv = service.client(KvStoreService, { headers: HEADERS, signal: AbortSignal.timeout(2000) });
  await kv.batchPut({ entries: [{ key: 'a', valueBase64: base64('1') }] });
  expect((await kv.batchGet({ keys: ['a'] })).items).toHaveLength(1);
  leave.abort();
  await waiting;
});

serviceTest('never hands out a blob Storage returned damaged or cut short', async ({ mockRoute, start }) => {
  expectCall(mockRoute('storage', 'GET', CONTENT))
    .willOnce(reply({ body: 'b blob' }))
    .willOnce(cutAfter(2, reply({ body: 'a blob' })))
    .willRepeatedly(reply({ body: 'a blob' }));
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  expect((await read()).status).toBe(404);
  // The cut answer is an attempt that failed: a repeat of it, by the service or by the caller, gets the whole blob.
  const second = await read();
  expect(second.ok ? await second.text() : 'a blob').toBe('a blob');
  expect(await (await read()).text()).toBe('a blob');
});

serviceTest('answers NOT_FOUND for a blob that Storage has lost too', async ({ mockRoute, start }) => {
  expectCall(mockRoute('storage', 'GET', CONTENT)).willOnce(replyError('NOT_FOUND'));
  const service = await start();
  const answer = await (await remoteBlob(service, 'a blob'))();
  expect(answer.status).toBe(404);
  expect(await answer.text()).toContain('KV_BLOB_NOT_FOUND');
});

serviceTest('finishes the request under way when a release stops it', async ({ mockRoute, start }) => {
  const content = mockRoute('storage', 'GET', CONTENT);
  expectCall(content).willOnce(delay(300, reply({ body: 'a blob' })));
  const service = await start();
  const read = await remoteBlob(service, 'a blob');
  const waiting = read();
  await content.called();
  const [answer, end] = await Promise.all([waiting, service.stop()]);
  expect(await answer.text()).toBe('a blob');
  expect(end.code).toBe(0);
});

serviceTest('keeps every write it confirmed when it is killed', async ({ start }) => {
  const service = await start();
  const kv = () => service.client(KvStoreService, { headers: HEADERS });
  const keys = Array.from({ length: 40 }, (_, index) => `k${String(index)}`);
  let confirmed = 0;
  const writes = (async () => {
    for (const key of keys) {
      await kv().batchPut({ entries: [{ key, valueBase64: base64(key) }] });
      confirmed += 1;
      if (confirmed === 20) void service.kill();
    }
  })().catch(() => undefined);
  await writes;
  await service.restart();
  expect((await kv().batchGet({ keys: keys.slice(0, confirmed) })).missingKeys).toEqual([]);
});

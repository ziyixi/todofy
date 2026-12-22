/** The KV store's backup and restore jobs while they are killed, Storage misbehaves or the disk is full. */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { KvStoreService } from '@ziyixi/proto/kvstore/v1/kvstore_pb';
import {
  blackhole,
  crash,
  expect,
  expectCall,
  garbage,
  replyError,
  serviceTest,
  succeeded,
  type RunningService,
} from '@ziyixi/service-test';
import { fakeStorage } from '@ziyixi/service-test/storage';

const HEADERS = { authorization: `Bearer ${process.env['KV_TEST_TOKEN'] ?? ''}` };
// Over the inline limit, so half of the records become blobs.
const value = (key: string): string => Buffer.from(key.repeat(key.startsWith('big') ? 40_000 : 1)).toString('base64');
const kv = (service: RunningService) => service.client(KvStoreService, { headers: HEADERS });

async function put(service: RunningService, ...keys: string[]): Promise<void> {
  await kv(service).batchPut({ entries: keys.map((key) => ({ key, valueBase64: value(key) })) });
}

async function expectAll(service: RunningService, ...keys: string[]): Promise<void> {
  const { items } = await kv(service).batchGet({ keys });
  expect(items.map((item) => item.key).sort()).toEqual([...keys].sort());
  for (const item of items) if (!item.isBlob) expect(item.valueBase64).toBe(value(item.key));
}

serviceTest('a backup killed after Storage took it loses nothing', async ({ mockRoute, start }) => {
  const storage = fakeStorage(mockRoute);
  const service = await start();
  await put(service, 'a', 'big1');
  succeeded(await service.run(['snapshot-base']));
  await put(service, 'b', 'big2');
  // The power goes once the manifest is stored and before the program can note that it is.
  expectCall(storage.upload, ({ headers }) => (headers['x-storage-batch'] ?? '').includes('-delta.json')).willOnce(
    crash({ after: storage.accept }),
  );
  expect((await service.run(['flush-delta'])).signal).toBe('SIGKILL');
  await service.start();
  succeeded(await service.run(['flush-delta']));
  await service.kill();
  await rm(join(service.dataDir), { recursive: true });
  succeeded(await service.run(['restore']));
  await service.start();
  await expectAll(service, 'a', 'b', 'big1', 'big2');
});

serviceTest('a restore killed half way is not taken for a whole store', async ({ mockRoute, start }) => {
  const storage = fakeStorage(mockRoute);
  const service = await start();
  await put(service, 'a');
  succeeded(await service.run(['snapshot-base']));
  await put(service, 'b');
  succeeded(await service.run(['flush-delta']));
  await service.kill();
  await rm(service.dataDir, { recursive: true });
  // The delta's own bytes are the last thing a restore reads.
  let reads = 0;
  expectCall(storage.read, ({ query }) => (query['key'] ?? '').startsWith('objects/') && ++reads === 2).willOnce(
    crash(),
  );
  expect((await service.run(['restore'])).signal).toBe('SIGKILL');
  succeeded(await service.run(['restore']));
  await service.start();
  await expectAll(service, 'a', 'b');
});

serviceTest(
  'a backup that gets nonsense or a refusal from Storage fails and is made up for',
  async ({ mockRoute, start }) => {
    const storage = fakeStorage(mockRoute);
    const service = await start();
    await put(service, 'a', 'big1');
    expectCall(storage.list).willOnce(garbage());
    expect((await service.run(['snapshot-base'])).code).not.toBe(0);
    expectCall(storage.upload).willOnce(replyError('PERMISSION_DENIED'));
    expect((await service.run(['snapshot-base'])).code).not.toBe(0);
    await put(service, 'b');
    succeeded(await service.run(['flush-delta']));
    await service.kill();
    await rm(service.dataDir, { recursive: true });
    succeeded(await service.run(['restore']));
    await service.start();
    await expectAll(service, 'a', 'b', 'big1');
  },
);

serviceTest('serves while a backup waits for Storage', async ({ mockRoute, start }) => {
  const storage = fakeStorage(mockRoute);
  expectCall(storage.list).willRepeatedly(blackhole());
  const service = await start();
  await put(service, 'a');
  const backup = service.run(['snapshot-base']);
  await storage.list.called();
  await put(service, 'b');
  await expectAll(service, 'a', 'b');
  await service.kill();
  await service.crash();
  expect((await backup).signal).toBe('SIGKILL');
});

serviceTest('a full disk refuses the write and keeps what was confirmed', async ({ start }) => {
  const service = await start();
  await put(service, 'a');
  await service.restart({ maxFileBytes: 512 * 1024 });
  const text = Buffer.alloc(24_000, 'x').toString('base64');
  let refused: unknown;
  let written = 0;
  for (; written < 100 && refused === undefined; written += 1)
    refused = await kv(service)
      .batchPut({ entries: [{ key: `n${String(written)}`, valueBase64: text }] })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  expect(refused).toBeDefined();
  await expectAll(service, 'a');
  await service.restart({});
  await put(service, 'b');
  await expectAll(service, 'a', 'b');
  const kept = Array.from({ length: written - 1 }, (_, index) => `n${String(index)}`);
  expect((await kv(service).batchGet({ keys: kept })).missingKeys).toEqual([]);
});

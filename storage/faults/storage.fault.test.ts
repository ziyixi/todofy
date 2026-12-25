/** Keeping other apps' files while Dropbox, R2, Access or Home fails: the production bundle and its real storage. */
import { createHash } from 'node:crypto';
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { Namespace_Tier } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { blackhole, callReal, expect, expectCall, fail, serviceTest, trickle, waitFor } from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { status, statusFaults } from '@ziyixi/service-test/status';
import { HASH } from '../worker/test/runtime/fake-dropbox.ts';
import { appKey, connect, dropbox, HOUR, MINUTE, read, write } from './support.ts';

const FILE = '/namespaces/sample/notes.txt';

serviceTest("keeps an app's file and its key over a restart", async ({ mockHost, start }) => {
  dropbox(mockHost);
  const service = await start();
  const key = await appKey(service);
  expect((await write(service, key, 'synthetic')).status).toBe(200);
  await service.restart();
  expect(await read(service, key)).toBe('synthetic');
});

serviceTest('takes each setting of a namespace alone, as the page sends it', async ({ mockHost, start }) => {
  dropbox(mockHost);
  const service = await start();
  await appKey(service);
  const owner = service.client(StorageUiService);
  const name = 'namespaces/sample';
  const settings = { tier: Namespace_Tier.A, cleanupEnabled: false };
  expect(
    await owner.updateNamespace({ namespace: { name, tier: Namespace_Tier.A }, updateMask: { paths: ['tier'] } }),
  ).toMatchObject(settings);
  for (const cleanupEnabled of [true, false]) {
    // The page holds the whole namespace; its client puts only the masked field on the wire.
    const namespace = { name, tier: Namespace_Tier.A, cleanupEnabled };
    expect(await owner.updateNamespace({ namespace, updateMask: { paths: ['cleanup_enabled'] } })).toMatchObject({
      ...settings,
      cleanupEnabled,
    });
  }
});

serviceTest('refuses a write in time while Dropbox is silent, and takes it afterwards', async ({ mockHost, start }) => {
  const { fake, uploads } = dropbox(mockHost);
  const service = await start({ timeScale: 0.02 });
  const key = await appKey(service);
  expectCall(uploads.method).willOnce(blackhole()).willRepeatedly(uploads.answer);
  expect((await write(service, key, 'synthetic')).status).toBe(503);
  expect(fake.files.has(FILE)).toBe(false);
  expect((await write(service, key, 'synthetic')).status).toBe(200);
  expect(await read(service, key)).toBe('synthetic');
});

serviceTest(
  "refuses in time while Dropbox's answers trickle in, and goes on afterwards",
  async ({ mockHost, start }) => {
    const { fake, tokens, uploads } = dropbox(mockHost);
    const service = await start({ timeScale: 0.02 });
    const key = await appKey(service);
    // The token of a new process: every call waits for this one answer.
    await service.restart({ timeScale: 0.02 });
    expectCall(tokens.method).willOnce(trickle(tokens.answer)).willRepeatedly(tokens.answer);
    expect((await write(service, key, 'synthetic')).status).toBe(503);
    expectCall(uploads.method).willOnce(trickle()).willRepeatedly(uploads.answer);
    expect((await write(service, key, 'synthetic')).status).toBe(503);
    expect(fake.files.has(FILE)).toBe(false);
    expect((await write(service, key, 'synthetic')).status).toBe(200);
    expect(await read(service, key)).toBe('synthetic');
  },
);

serviceTest('resumes the same part after the copy bucket stops reading', async (test) => {
  const { fake } = dropbox(test.mockHost);
  const key = 'sto_' + 'v'.repeat(43);
  const service = await test.start({ timeScale: 0.01, env: { VPS_BACKUP_KEY: key } });
  await appKey(service);
  const day = '2026-12-09T104000Z';
  const prefix = `backups/${day}/`;
  const part = prefix + 'synthetic/items/00001.ndjson.gz';
  const data = new TextEncoder().encode('synthetic part');
  fake.files.set('/namespaces/vps-copies/' + part, { bytes: data, revision: 'rev-1' });
  fake.listPages = [{ entries: [{ '.tag': 'folder', name: day }], has_more: false, cursor: 'synthetic-backups' }];
  const body = new TextEncoder().encode(
    JSON.stringify({
      format: 'vps-backup-v1',
      databases: [{ name: 'synthetic' }],
      tables: [
        {
          name: 'synthetic/items',
          database: 'synthetic',
          table: 'items',
          columns: ['rowid', 'body'],
          rows: 1,
          parts: [
            { key: part, rows: 1, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') },
          ],
        },
      ],
    }),
  );
  const hash = HASH(body);
  const batch = {
    objects: [{ key: prefix + 'manifest.json', size_bytes: body.byteLength, content_hash: hash }],
    content_hash: hash,
  };
  const bucket = test.binding('STORAGE_BACKUPS');
  // By its key: Storage's own first backup writes into this bucket at about the same time.
  expectCall(bucket, { method: 'put', key: `vps-copies/${part}` })
    .willOnce(blackhole())
    .willRepeatedly(callReal());
  const committed = await service.fetch('/api/storage/v1/content', {
    method: 'POST',
    body,
    headers: {
      authorization: 'Bearer ' + key,
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
      'x-storage-batch': JSON.stringify(batch),
    },
  });
  expect(committed.status).toBe(200);
  await service.logged(/"vps_copy".*"failed":"provider_error".*"next":0/u);
  await service.advanceClock(2 * MINUTE);
  await service.logged(/"vps_copy".*"copied".*"parts":1/u);
});

serviceTest('serves files while R2 refuses its own backup, says so, and backs up later', async (test) => {
  dropbox(test.mockHost);
  const service = await test.start({ timeScale: 0.02 });
  const key = await appKey(service);
  await write(service, key, 'synthetic');
  const codes = async () => (await status(service)).signals.map(({ code }) => code);
  expectCall(test.binding('STORAGE_BACKUPS'), { method: 'put' }).willRepeatedly(fail());
  // A day later the backup is due; three failed steps, a minute apart, fail it.
  await service.advanceClock(24 * HOUR);
  for (const failed of [1, 2, 3]) {
    await service.logged(/"backup".*"error"/u, failed);
    await service.advanceClock(2 * MINUTE);
  }
  expect(await codes()).toContain('backup_failed');
  expect(await read(service, key)).toBe('synthetic');
  expectCall(test.binding('STORAGE_BACKUPS'), { method: 'put' }).willRepeatedly(callReal());
  await service.advanceClock(HOUR);
  await service.logged(/"backup".*"done"/u);
  // It logs that before it clears the old backups out and records the result.
  await waitFor(async () => expect(await codes()).not.toContain('backup_failed'));
});

serviceTest('serves the page without the private apps while Home is silent', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const page = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect([page.status, page.headers.get('content-type')]).toEqual([200, 'text/html; charset=utf-8']);
});

loginFaults('https://storage.example.com/api/v1/overview');
programsFaults(
  'StorageApi',
  StorageUiService,
  {
    read: (api) => api.getOverview({ name: 'overview' }),
    ready: connect,
    change: (api) =>
      api.updateQuota({ quota: { name: 'quota', limitBytes: 10_000_000_000 }, updateMask: { paths: ['limit_bytes'] } }),
  },
  ({ mockHost }) => dropbox(mockHost),
);
statusFaults('storage', []);

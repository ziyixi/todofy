/** What Storage tells Home of itself: each signal raised by what causes it, and gone once that clears. */
import { createHash } from 'node:crypto';
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import {
  callReal,
  eventually,
  expect,
  expectCall,
  fail,
  replyHttp,
  serviceTest,
  type RunningService,
} from '@ziyixi/service-test';
import { causes, reported } from '@ziyixi/service-test/status';
import { appKey, commitBatch, connect, DAY, dropbox, HOUR, MINUTE, write } from './support.ts';

const encoder = new TextEncoder();
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const has = (service: RunningService, code: string) =>
  eventually(async () => expect(await reported(service)).toContain(code));
const cleared = (service: RunningService, code: string) =>
  eventually(async () => expect(await reported(service)).not.toContain(code));

serviceTest('says that Dropbox is not connected until the owner connects it', async ({ mockHost, start }) => {
  dropbox(mockHost);
  const service = await start();
  expect(await reported(service)).toContain('provider_not_connected');
  await connect(service);
  expect(await reported(service)).not.toContain('provider_not_connected');
});

serviceTest(
  'reports each Dropbox provider error while it holds, and clears once writes succeed',
  async ({ mockHost, start }) => {
    const { fake, uploads } = dropbox(mockHost);
    const service = await start({ env: { DEV_USAGE_FLUSH_MS: '1' } });
    const key = await appKey(service);

    expectCall(uploads.method).willOnce(replyHttp(403)).willRepeatedly(uploads.answer);
    expect((await write(service, key, 'synthetic', 'a.txt')).status).toBe(400);
    expect(await reported(service)).toContain('provider_connection_invalid');
    await service.advanceClock(MINUTE);
    expect((await write(service, key, 'synthetic', 'a.txt')).status).toBe(200);
    await cleared(service, 'provider_connection_invalid');

    fake.uploadFault = 'insufficient_space';
    expect((await write(service, key, 'synthetic', 'b.txt')).status).toBe(507);
    expect(await reported(service)).toContain('provider_insufficient_space');
    fake.uploadFault = null;
    await service.advanceClock(MINUTE);
    expect((await write(service, key, 'synthetic', 'b.txt')).status).toBe(200);
    await cleared(service, 'provider_insufficient_space');

    expectCall(uploads.method).willOnce(replyHttp(503)).willRepeatedly(uploads.answer);
    expect((await write(service, key, 'synthetic', 'c.txt')).status).toBe(503);
    expect(await reported(service)).toContain('provider_unavailable');
    await service.advanceClock(MINUTE);
    expect((await write(service, key, 'synthetic', 'c.txt')).status).toBe(200);
    await cleared(service, 'provider_unavailable');

    expectCall(uploads.method).willOnce(replyHttp(400)).willRepeatedly(uploads.answer);
    expect((await write(service, key, 'synthetic', 'd.txt')).status).toBe(400);
    expect(await reported(service)).toContain('provider_error');
    await service.advanceClock(MINUTE);
    expect((await write(service, key, 'synthetic', 'd.txt')).status).toBe(200);
    await cleared(service, 'provider_error');
  },
);

serviceTest(
  'warns at 80% of quota, then refuses tier-B writes at 100%, until the limit rises',
  async ({ mockHost, start }) => {
    dropbox(mockHost);
    const service = await start();
    const key = await appKey(service);
    const owner = service.client(StorageUiService);
    await owner.updateQuota({ quota: { name: 'quota', limitBytes: 100 }, updateMask: { paths: ['limit_bytes'] } });

    expect((await write(service, key, 'a'.repeat(85), 'a.txt')).status).toBe(200);
    expect(await reported(service)).toContain('quota_warning');
    expect(await reported(service)).not.toContain('quota_exceeded');

    expect((await write(service, key, 'b'.repeat(20), 'b.txt')).status).toBe(200);
    expect(await reported(service)).toContain('quota_exceeded');
    expect(await reported(service)).not.toContain('quota_warning');
    expect((await write(service, key, 'c', 'c.txt')).status).toBe(507);

    await owner.updateQuota({ quota: { name: 'quota', limitBytes: 1000 }, updateMask: { paths: ['limit_bytes'] } });
    const after = await reported(service);
    expect(after).not.toContain('quota_warning');
    expect(after).not.toContain('quota_exceeded');
  },
);

serviceTest(
  'says when no object scan has reconciled totals for a week, until a scan succeeds',
  async ({ mockHost, start }) => {
    const { listFolder } = dropbox(mockHost);
    expectCall(listFolder.method).willRepeatedly(replyHttp(500));
    const service = await start();
    await connect(service);
    await service.advanceClock(7 * DAY + HOUR);
    expect(await reported(service)).toContain('scan_stale');

    expectCall(listFolder.method).willRepeatedly(listFolder.answer);
    await service.advanceClock(13 * HOUR);
    await cleared(service, 'scan_stale');
  },
);

serviceTest(
  'says when a UTC day sees 100 unknown machine keys, until two UTC days later',
  async ({ mockHost, start }) => {
    dropbox(mockHost);
    const service = await start();
    await connect(service);
    const headers = { authorization: `Bearer sto_${'x'.repeat(43)}` };
    for (let i = 0; i < 101; i++) {
      expect((await service.fetch('/api/storage/v1/content?key=notes.txt', { headers })).status).toBe(401);
    }
    expect(await reported(service)).toContain('machine_auth_refused');
    await service.advanceClock(2 * DAY + MINUTE);
    expect(await reported(service)).not.toContain('machine_auth_refused');
  },
);

serviceTest(
  'says when rolling copy retention fails three times in a row, until listing recovers',
  async ({ mockHost, start }) => {
    const { listFolder } = dropbox(mockHost);
    const service = await start({
      env: { BACKUP_OBJECT_CALLERS: '{"sample":"sample"}', BACKUP_ROLLING_RETENTION: '["sample"]' },
    });
    await connect(service);
    await cleared(service, 'maintenance_mode');
    expectCall(listFolder.method).willRepeatedly(replyHttp(500));
    await eventually(async () => {
      await service.advanceClock(HOUR + MINUTE);
      expect(await reported(service)).toContain('copy_retention_failed');
    });
    expect(await causes(service, 'copy_retention_failed')).toEqual(['unavailable']);

    expectCall(listFolder.method).willRepeatedly(listFolder.answer);
    await eventually(async () => {
      await service.advanceClock(HOUR + MINUTE);
      expect(await reported(service)).not.toContain('copy_retention_failed');
    });
  },
);

serviceTest('says when VPS backups or their R2 second copies fall behind, until both catch up', async (test) => {
  const { fake } = dropbox(test.mockHost);
  const key = 'sto_' + 'v'.repeat(43);
  const service = await test.start({ env: { VPS_BACKUP_KEY: key } });
  await connect(service);

  await service.advanceClock(37 * HOUR);
  expect(await reported(service)).toContain('vps_backup_stale');

  const commitVps = async (day: string) => {
    const prefix = `backups/${day}/`;
    const part = prefix + 'synthetic/items/00001.ndjson.gz';
    const data = encoder.encode(`synthetic part ${day}`);
    fake.files.set('/namespaces/vps-copies/' + part, { bytes: data, revision: `rev-${day}` });
    const manifest = encoder.encode(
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
            parts: [{ key: part, rows: 1, bytes: data.byteLength, sha256: sha256(data) }],
          },
        ],
      }),
    );
    expect((await commitBatch(service, key, [{ key: prefix + 'manifest.json', bytes: manifest }])).status).toBe(200);
  };
  fake.childrenOnly = true;
  const bucket = test.binding('STORAGE_BACKUPS');
  expectCall(bucket, { method: 'put', key: /^vps-copies\// }).willRepeatedly(fail());
  await commitVps('2026-12-09T104000Z');
  expect(await reported(service)).not.toContain('vps_backup_stale');

  // A newer backup committed strictly after the uncopied clock started makes vps_copy_stale fire past 3 days.
  await service.advanceClock(MINUTE);
  await commitVps('2026-12-09T104100Z');
  await service.advanceClock(3 * DAY + HOUR);
  await has(service, 'vps_copy_stale');

  expectCall(bucket, { method: 'put', key: /^vps-copies\// }).willRepeatedly(callReal());
  await eventually(async () => {
    await service.advanceClock(HOUR);
    expect(await reported(service)).not.toContain('vps_copy_stale');
  });
});

serviceTest('says when KV backups or their R2 second copies fall behind, until both catch up', async (test) => {
  const { fake } = dropbox(test.mockHost);
  const key = 'sto_' + 'k'.repeat(43);
  const service = await test.start({ env: { KV_BACKUP_KEY: key } });
  await connect(service);

  await service.advanceClock(37 * HOUR);
  expect(await reported(service)).toContain('kv_backup_stale');

  const commitKv = async (stamp: string) => {
    const data = encoder.encode(`synthetic kv blob ${stamp}`);
    const digest = sha256(data);
    const objectKey = `objects/${digest}`;
    const manifestKey = `manifests/${stamp}-base.json`;
    const manifest = encoder.encode(
      JSON.stringify({
        format: 'kv-backup-v1',
        kind: 'base',
        created_at: '2026-12-09T10:40:00Z',
        base_manifest: null,
        objects: [{ key: objectKey, bytes: data.byteLength, sha256: digest }],
      }),
    );
    expect(
      (
        await commitBatch(service, key, [
          { key: objectKey, bytes: data },
          { key: manifestKey, bytes: manifest },
        ])
      ).status,
    ).toBe(200);
  };
  fake.childrenOnly = true;
  const bucket = test.binding('STORAGE_BACKUPS');
  expectCall(bucket, { method: 'put', key: /^kv-copies\// }).willRepeatedly(fail());
  await commitKv('2026-12-09T104000Z');
  expect(await reported(service)).not.toContain('kv_backup_stale');

  await service.advanceClock(MINUTE);
  await commitKv('2026-12-09T104100Z');
  await service.advanceClock(3 * DAY + HOUR);
  await has(service, 'kv_copy_stale');

  expectCall(bucket, { method: 'put', key: /^kv-copies\// }).willRepeatedly(callReal());
  await eventually(async () => {
    await service.advanceClock(HOUR);
    expect(await reported(service)).not.toContain('kv_copy_stale');
  });
});

serviceTest(
  'says when code backups or code restore drills go stale, until each commits',
  async ({ mockHost, start }) => {
    dropbox(mockHost);
    const key = 'sto_' + 'c'.repeat(43);
    const service = await start({ env: { CODE_BACKUP_KEY: key } });
    await connect(service);

    await service.advanceClock(37 * HOUR);
    expect(await reported(service)).toContain('code_backup_stale');
    expect(await reported(service)).not.toContain('code_drill_stale');

    await service.advanceClock(7 * DAY);
    expect(await reported(service)).toContain('code_backup_stale');
    expect(await reported(service)).toContain('code_drill_stale');

    const manifest = encoder.encode(JSON.stringify({ format: 'code-backup-v1' }));
    expect(
      (await commitBatch(service, key, [{ key: 'backups/2026-12/2026-12-09T104000Z/manifest.json', bytes: manifest }]))
        .status,
    ).toBe(200);
    expect(await reported(service)).not.toContain('code_backup_stale');
    expect(await reported(service)).toContain('code_drill_stale');

    const drill = encoder.encode(JSON.stringify({ ok: true }));
    expect(
      (await commitBatch(service, key, [{ key: 'drills/2026/2026-12-09T104000Z.json', bytes: drill }])).status,
    ).toBe(200);
    expect(await reported(service)).not.toContain('code_drill_stale');
  },
);

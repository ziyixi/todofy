/**
 * BackupObjects (src/backup-objects.ts) through real service bindings with props in workerd: a caller the allowlist
 * pairs with its namespace creates, reads the metadata and content of and lists objects there, create-only, with its length and
 * content hash checked and its bytes counted in the quota; a caller asking for another namespace, one the allowlist does
 * not name and one without props are refused before anything is read; there is no way to delete. Its namespace starts
 * at tier A. Fake Dropbox only.
 */
import { afterEach, expect, it } from 'vitest';
import { HASH, harness } from './harness.ts';

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

it('creates, reads and lists in the namespace its binding names, and refuses everything else', async () => {
  current = await harness();
  await current.connect();
  const body = new TextEncoder().encode('synthetic backup part');
  const created = await current.backupObjects(
    'allowed',
    'create',
    ['home/2026-11-28/part-0001.gz', body.byteLength, HASH(body)],
    body,
  );
  expect(created).toEqual({
    ok: {
      key: 'home/2026-11-28/part-0001.gz',
      revision: expect.any(String) as string,
      size_bytes: body.byteLength,
      content_hash: HASH(body),
    },
  });
  expect(current.provider.files.has('/namespaces/home-copies/home/2026-11-28/part-0001.gz')).toBe(true);
  expect(await current.backupObjects('allowed', 'stat', ['home/2026-11-28/part-0001.gz'])).toMatchObject({
    ok: { size_bytes: body.byteLength },
  });
  expect(await current.backupObjects('allowed', 'stat', ['home/absent.gz'])).toEqual({ ok: null });
  expect(await current.backupObjects('allowed', 'list', ['home/', '', 10])).toMatchObject({
    ok: { objects: [{ key: 'home/2026-11-28/part-0001.gz' }] },
  });
  expect(await current.backupObjects('allowed', 'get', ['home/2026-11-28/part-0001.gz'])).toEqual({
    ok: {
      metadata: {
        key: 'home/2026-11-28/part-0001.gz',
        revision: expect.any(String) as string,
        size_bytes: body.byteLength,
        content_hash: HASH(body),
      },
      body: 'synthetic backup part',
    },
  });
  expect(await current.backupObjects('allowed', 'get', ['home/absent.gz'])).toEqual({ ok: null });
  expect(await current.backupObjects('allowed', 'get', ['../escape.gz'])).toEqual({ error: 'BAD_REQUEST' });

  // Create-only, the length and hash checked, at most 32 MiB.
  expect(
    await current.backupObjects(
      'allowed',
      'create',
      ['home/2026-11-28/part-0001.gz', body.byteLength, HASH(body)],
      body,
    ),
  ).toEqual({ error: 'REVISION_CONFLICT' });
  expect(
    await current.backupObjects('allowed', 'create', ['home/short.gz', body.byteLength + 1, HASH(body)], body),
  ).toEqual({ error: 'UPLOAD_LENGTH_MISMATCH' });
  expect(
    await current.backupObjects('allowed', 'create', ['home/hash.gz', body.byteLength, 'f'.repeat(64)], body),
  ).toEqual({ error: 'BAD_REQUEST' });
  expect(
    await current.backupObjects('allowed', 'create', ['home/large.gz', 32 * 1024 * 1024 + 1, HASH(body)], body),
  ).toEqual({ error: 'UPLOAD_TOO_LARGE' });
  expect(await current.backupObjects('allowed', 'create', ['../escape.gz', body.byteLength, HASH(body)], body)).toEqual(
    { error: 'BAD_REQUEST' },
  );
  expect(await current.backupObjects('allowed', 'delete', ['home/2026-11-28/part-0001.gz'])).toMatchObject({
    error: expect.any(String) as string,
  });
  expect(current.provider.files.has('/namespaces/home-copies/home/2026-11-28/part-0001.gz')).toBe(true);

  // Another namespace, an app the allowlist does not name, no props: refused, and no file anywhere else.
  for (const binding of ['other', 'stranger', 'bare'] as const) {
    expect(
      await current.backupObjects(binding, 'create', ['x.gz', body.byteLength, HASH(body)], body),
      binding,
    ).toEqual({ error: 'CALLER_NOT_ALLOWED' });
    expect(await current.backupObjects(binding, 'stat', ['home/2026-11-28/part-0001.gz']), binding).toEqual({
      error: 'CALLER_NOT_ALLOWED',
    });
    expect(await current.backupObjects(binding, 'list', ['', '', 10]), binding).toEqual({
      error: 'CALLER_NOT_ALLOWED',
    });
    expect(await current.backupObjects(binding, 'get', ['home/2026-11-28/part-0001.gz']), binding).toEqual({
      error: 'CALLER_NOT_ALLOWED',
    });
  }
  expect([...current.provider.files.keys()].filter((path) => !path.startsWith('/namespaces/home-copies/'))).toEqual([]);

  // Counted in the quota. The namespace started at tier A, so it writes on at the quota; set to tier B by the owner,
  // it is refused there, and back at A it writes on.
  const overview = async () =>
    (
      await (
        await current?.owner('overview')
      )?.json<{ quota: { used_bytes?: number; namespaces?: { name: string; tier: string }[] } }>()
    )?.quota;
  expect(await overview()).toMatchObject({
    used_bytes: body.byteLength,
    namespaces: [{ name: 'namespaces/home-copies', tier: 'a' }],
  });
  expect(
    (await current.owner('quota?update_mask=limit_bytes', 'PATCH', { name: 'quota', limit_bytes: body.byteLength }))
      .status,
  ).toBe(200);
  expect(
    await current.backupObjects(
      'allowed',
      'create',
      ['home/2026-11-28/part-0002.gz', body.byteLength, HASH(body)],
      body,
    ),
  ).toMatchObject({ ok: { size_bytes: body.byteLength } });
  expect(
    (
      await current.owner('namespaces/home-copies?update_mask=tier', 'PATCH', {
        name: 'namespaces/home-copies',
        tier: 'b',
      })
    ).status,
  ).toBe(200);
  expect(
    await current.backupObjects(
      'allowed',
      'create',
      ['home/2026-11-29/part-0001.gz', body.byteLength, HASH(body)],
      body,
    ),
  ).toEqual({ error: 'QUOTA_EXCEEDED' });
  expect(
    (
      await current.owner('namespaces/home-copies?update_mask=tier', 'PATCH', {
        name: 'namespaces/home-copies',
        tier: 'a',
      })
    ).status,
  ).toBe(200);
  expect(
    await current.backupObjects(
      'allowed',
      'create',
      ['home/2026-11-29/part-0001.gz', body.byteLength, HASH(body)],
      body,
    ),
  ).toMatchObject({ ok: { size_bytes: body.byteLength } });
  expect(await overview()).toMatchObject({ used_bytes: 3 * body.byteLength });
}, 120_000);

it('lets an app that retires its own copy start its cleanup under rolling retention, and no other', async () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const NS = 'mail-hero-copies';
  const CALLERS = '{"home":"home-copies","mail-hero":"mail-hero-copies"}';
  const create = async (binding: 'allowed' | 'retiring', key: string, text: string) => {
    const body = bytes(text);
    const answer = await current?.backupObjects(binding, 'create', [key, body.byteLength, HASH(body)], body);
    if (answer === undefined || !('ok' in answer)) throw new Error('rejected: ' + JSON.stringify(answer));
    return answer.ok as { key: string; revision: string; size_bytes: number; content_hash: string };
  };
  const ID = 'retention-20261210t000000z';
  const publish = async (id: string, binding: 'allowed' | 'retiring' = 'retiring', namespace = NS) => {
    const kept = await create(binding, `snapshots/new-${id}/manifest.json`, '{"kept":true}');
    const old = await create(binding, `snapshots/old-${id}/part.bin`, 'old part ' + id);
    const manifest = {
      format: 'storage-cleanup-v1',
      manifest_id: id,
      namespace,
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      roots: [{ namespace, key: kept.key, revision: kept.revision }],
      entries: [old],
    };
    await create(binding, `.storage-cleanup/${id}.json`, JSON.stringify(manifest));
    return old;
  };

  // Without the namespace in BACKUP_ROLLING_RETENTION, retire is refused and nothing moves.
  current = await harness(false, { callers: CALLERS });
  await current.connect();
  const kept = await publish(ID);
  expect(await current.backupObjects('retiring', 'retire', [ID])).toEqual({ error: 'RETENTION_NOT_ALLOWED' });
  expect(current.provider.files.has(`/namespaces/${NS}/` + kept.key)).toBe(true);
  await current.dispose();

  // Listed, its own app starts the cleanup: the manifest is checked and its entries wait in the trash. A listed
  // namespace whose retention Storage plans itself (home's) takes no app's manifest.
  current = await harness(false, { callers: CALLERS, retention: '["home-copies","mail-hero-copies"]' });
  await current.connect();
  await publish('home-' + ID, 'allowed', 'home-copies');
  expect(await current.backupObjects('allowed', 'retire', ['home-' + ID])).toEqual({ error: 'RETENTION_NOT_ALLOWED' });
  const old = await publish(ID);
  expect(await current.backupObjects('retiring', 'retire', ['Not An Id'])).toEqual({ error: 'BAD_REQUEST' });
  for (const binding of ['other', 'stranger', 'bare'] as const) {
    expect(await current.backupObjects(binding, 'retire', [ID]), binding).toEqual({ error: 'CALLER_NOT_ALLOWED' });
  }
  expect(await current.backupObjects('retiring', 'retire', [ID])).toEqual({ ok: { manifest_id: ID } });
  const trashed = `/namespaces/${NS}/.storage-trash/` + ID + '/' + old.key;
  for (let attempt = 0; attempt < 100 && !current.provider.files.has(trashed); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  expect(current.provider.files.has(trashed)).toBe(true);
  expect(current.provider.files.has(`/namespaces/${NS}/` + old.key)).toBe(false);
  // Once only: while the batch notes what it moved, another ask is BUSY.
  let again = await current.backupObjects('retiring', 'retire', [ID]);
  for (let attempt = 0; attempt < 100 && 'error' in again && again.error === 'BUSY'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    again = await current.backupObjects('retiring', 'retire', [ID]);
  }
  expect(again).toEqual({ error: 'MANIFEST_REUSED' });
  // The namespace's cleanup now reads on (the deployment variable is its switch).
  const overview = await (
    await current.owner('overview')
  ).json<{ quota: { namespaces?: { name: string; cleanup_enabled?: boolean }[] } }>();
  expect(overview.quota.namespaces?.find((row) => row.name === `namespaces/${NS}`)).toMatchObject({
    cleanup_enabled: true,
  });
}, 120_000);

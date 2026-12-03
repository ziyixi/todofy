/**
 * BackupObjects (src/backup-objects.ts) through real service bindings with props in workerd: a caller the allowlist
 * pairs with its namespace creates, reads the metadata of and lists objects there, create-only, with its length and
 * content hash checked and its bytes counted in the quota; a caller asking for another namespace, one the allowlist does
 * not name and one without props are refused before anything is read; there is no way to delete. Its namespace starts
 * at tier A. Fake Dropbox only.
 */
import { afterEach, expect, it } from 'vitest';
import { HASH, harness } from './harness.ts';

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => { await current?.dispose(); current = undefined; });

it('creates, reads and lists in the namespace its binding names, and refuses everything else', async () => {
  current = await harness();
  await current.connect();
  const body = new TextEncoder().encode('synthetic backup part');
  const created = await current.backupObjects('allowed', 'create', ['home/2026-11-28/part-0001.gz', body.byteLength, HASH(body)], body);
  expect(created).toEqual({ ok: { key: 'home/2026-11-28/part-0001.gz', revision: expect.any(String) as string, size_bytes: body.byteLength, content_hash: HASH(body) } });
  expect(current.provider.files.has('/namespaces/home-copies/home/2026-11-28/part-0001.gz')).toBe(true);
  expect(await current.backupObjects('allowed', 'stat', ['home/2026-11-28/part-0001.gz'])).toMatchObject({ ok: { size_bytes: body.byteLength } });
  expect(await current.backupObjects('allowed', 'stat', ['home/absent.gz'])).toEqual({ ok: null });
  expect(await current.backupObjects('allowed', 'list', ['home/', '', 10])).toMatchObject({ ok: { objects: [{ key: 'home/2026-11-28/part-0001.gz' }] } });

  // Create-only, the length and hash checked, at most 32 MiB.
  expect(await current.backupObjects('allowed', 'create', ['home/2026-11-28/part-0001.gz', body.byteLength, HASH(body)], body)).toEqual({ error: 'REVISION_CONFLICT' });
  expect(await current.backupObjects('allowed', 'create', ['home/short.gz', body.byteLength + 1, HASH(body)], body)).toEqual({ error: 'UPLOAD_LENGTH_MISMATCH' });
  expect(await current.backupObjects('allowed', 'create', ['home/hash.gz', body.byteLength, 'f'.repeat(64)], body)).toEqual({ error: 'BAD_REQUEST' });
  expect(await current.backupObjects('allowed', 'create', ['home/large.gz', 32 * 1024 * 1024 + 1, HASH(body)], body)).toEqual({ error: 'UPLOAD_TOO_LARGE' });
  expect(await current.backupObjects('allowed', 'create', ['../escape.gz', body.byteLength, HASH(body)], body)).toEqual({ error: 'BAD_REQUEST' });
  expect(await current.backupObjects('allowed', 'delete', ['home/2026-11-28/part-0001.gz'])).toMatchObject({ error: expect.any(String) as string });
  expect(current.provider.files.has('/namespaces/home-copies/home/2026-11-28/part-0001.gz')).toBe(true);

  // Another namespace, an app the allowlist does not name, no props: refused, and no file anywhere else.
  for (const binding of ['other', 'stranger', 'bare'] as const) {
    expect(await current.backupObjects(binding, 'create', ['x.gz', body.byteLength, HASH(body)], body), binding).toEqual({ error: 'CALLER_NOT_ALLOWED' });
    expect(await current.backupObjects(binding, 'stat', ['home/2026-11-28/part-0001.gz']), binding).toEqual({ error: 'CALLER_NOT_ALLOWED' });
    expect(await current.backupObjects(binding, 'list', ['', '', 10]), binding).toEqual({ error: 'CALLER_NOT_ALLOWED' });
  }
  expect([...current.provider.files.keys()].filter((path) => !path.startsWith('/namespaces/home-copies/'))).toEqual([]);

  // Counted in the quota. The namespace started at tier A, so it writes on at the quota; set to tier B by the owner,
  // it is refused there, and back at A it writes on.
  const overview = async () => (await (await current?.owner('overview'))?.json<{ quota: { used_bytes?: number; namespaces?: { name: string; tier: string }[] } }>())?.quota;
  expect(await overview()).toMatchObject({ used_bytes: body.byteLength, namespaces: [{ name: 'namespaces/home-copies', tier: 'a' }] });
  expect((await current.owner('quota?update_mask=limit_bytes', 'PATCH', { name: 'quota', limit_bytes: body.byteLength })).status).toBe(200);
  expect(await current.backupObjects('allowed', 'create', ['home/2026-11-28/part-0002.gz', body.byteLength, HASH(body)], body)).toMatchObject({ ok: { size_bytes: body.byteLength } });
  expect((await current.owner('namespaces/home-copies?update_mask=tier', 'PATCH', { name: 'namespaces/home-copies', tier: 'b' })).status).toBe(200);
  expect(await current.backupObjects('allowed', 'create', ['home/2026-11-29/part-0001.gz', body.byteLength, HASH(body)], body)).toEqual({ error: 'QUOTA_EXCEEDED' });
  expect((await current.owner('namespaces/home-copies?update_mask=tier', 'PATCH', { name: 'namespaces/home-copies', tier: 'a' })).status).toBe(200);
  expect(await current.backupObjects('allowed', 'create', ['home/2026-11-29/part-0001.gz', body.byteLength, HASH(body)], body)).toMatchObject({ ok: { size_bytes: body.byteLength } });
  expect(await overview()).toMatchObject({ used_bytes: 3 * body.byteLength });
}, 120_000);

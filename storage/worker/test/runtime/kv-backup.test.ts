import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { KV_MANIFEST_FORMAT } from '../../src/kv-backup.ts';
import { HASH, harness } from './harness.ts';

const KEY = 'sto_' + 'q'.repeat(43);
let current: Awaited<ReturnType<typeof harness>> | undefined;

afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

function batch(files: readonly { readonly key: string; readonly data: Uint8Array }[]) {
  const body = new Uint8Array(files.reduce((sum, item) => sum + item.data.byteLength, 0));
  let offset = 0;
  for (const item of files) {
    body.set(item.data, offset);
    offset += item.data.byteLength;
  }
  const manifest = {
    objects: files.map((item) => ({ key: item.key, size_bytes: item.data.byteLength, content_hash: HASH(item.data) })),
    content_hash: HASH(body),
  };
  return {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
      'x-storage-batch': JSON.stringify(manifest),
    },
  };
}

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function counters(): Promise<Record<string, number>> {
  const answer = await current?.ops('status');
  if (answer === undefined || !('ok' in answer)) throw new Error('status rejected');
  return (answer.ok as { counters: Record<string, number> }).counters;
}

it('enforces create-only access on KV_BACKUP_KEY, deduplicates R2 copies, and refuses PUT', async () => {
  current = await harness(false, { kvKey: KEY });
  await current.connect();

  const shared = bytes('shared-kv-object-bytes');
  const sharedHash = sha256(shared);
  const seg1 = bytes('segment-day-1');
  const seg1Hash = sha256(seg1);
  const manifestKey = 'manifests/2026-12-12T040000Z-base.json';
  const manifest = bytes(
    JSON.stringify({
      format: KV_MANIFEST_FORMAT,
      kind: 'base',
      created_at: '2026-12-12T04:00:00Z',
      objects: [
        { key: `objects/${sharedHash}`, sha256: sharedHash, bytes: shared.byteLength },
        { key: `objects/${seg1Hash}`, sha256: seg1Hash, bytes: seg1.byteLength },
      ],
    }),
  );

  // Create-only batch upload succeeds; PUT replacement is refused with 403.
  expect(
    (
      await current.machine(
        'content',
        KEY,
        batch([
          { key: `objects/${sharedHash}`, data: shared },
          { key: `objects/${seg1Hash}`, data: seg1 },
        ]),
      )
    ).status,
  ).toBe(200);
  expect((await counters()).kv_backup_age_hours).toBeUndefined();

  const put = await current.machine(`content?key=${encodeURIComponent(manifestKey)}`, KEY, {
    method: 'PUT',
    body: 'x',
    headers: { 'content-length': '1', 'if-none-match': '*' },
  });
  expect(put.status).toBe(403);

  expect((await current.machine('content', KEY, batch([{ key: manifestKey, data: manifest }]))).status).toBe(200);
  expect((await counters()).kv_backup_age_hours).toBe(0);

  // Wait for Alarm to run kvCopyStep and copy objects + manifest into R2 kv-copies/.
  const bucket = await current.backups();
  for (let attempt = 0; attempt < 100 && (await bucket.head('kv-copies/' + manifestKey)) === null; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const copiedManifest = await bucket.get('kv-copies/' + manifestKey);
  expect(copiedManifest === null ? null : new Uint8Array(await copiedManifest.arrayBuffer())).toEqual(manifest);
  const copiedShared = await bucket.get(`kv-copies/objects/${sharedHash}`);
  expect(copiedShared === null ? null : new Uint8Array(await copiedShared.arrayBuffer())).toEqual(shared);
  expect((await counters()).kv_copy_age_hours).toBe(0);

  // Key can read back its own objects for empty-disk restore and rejects unknown keys.
  const read = await current.machine(`content?key=${encodeURIComponent(manifestKey)}`, KEY, { method: 'GET' });
  expect(read.status).toBe(200);
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(manifest);
  expect(
    (await current.machine('content', 'sto_' + 'z'.repeat(43), batch([{ key: manifestKey, data: manifest }]))).status,
  ).toBe(401);
}, 120_000);

it('returns x-storage-proven-backup on list and executes .storage-cleanup/ under BACKUP_ROLLING_RETENTION', async () => {
  current = await harness(false, {
    kvKey: KEY,
    drills: true,
    retention: '["home-copies","kv-copies"]',
  });
  await current.connect();

  const keptObj = bytes('kept-kv-object');
  const keptHash = sha256(keptObj);
  const oldObj = bytes('expired-kv-object');
  const oldHash = sha256(oldObj);
  const baseKey = 'manifests/2026-12-13T040000Z-base.json';
  const baseBytes = bytes(
    JSON.stringify({
      format: KV_MANIFEST_FORMAT,
      kind: 'base',
      created_at: '2026-12-13T04:00:00Z',
      objects: [{ key: `objects/${keptHash}`, sha256: keptHash, bytes: keptObj.byteLength }],
    }),
  );

  expect(
    (
      await current.machine(
        'content',
        KEY,
        batch([
          { key: `objects/${keptHash}`, data: keptObj },
          { key: `objects/${oldHash}`, data: oldObj },
        ]),
      )
    ).status,
  ).toBe(200);
  expect((await current.machine('content', KEY, batch([{ key: baseKey, data: baseBytes }]))).status).toBe(200);

  // Wait for the monthly restore drill on kv-copies to prove baseKey.
  for (let attempt = 0; attempt < 100 && (await counters()).drill_kv_age_hours === undefined; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  expect((await counters()).drill_kv_age_hours).toBe(0);

  // Listing manifests/ returns x-storage-proven-backup with the drill-proven base manifest key.
  const listed = await current.machine('list', KEY, {
    method: 'POST',
    body: JSON.stringify({ prefix: 'manifests/', cursor: '', page_size: 100 }),
    headers: { 'content-type': 'application/json' },
  });
  expect(listed.status).toBe(200);
  expect(listed.headers.get('x-storage-proven-backup')).toBe(baseKey);
  const listedJson = await listed.json<{
    objects: { key: string; revision: string; size_bytes: number; content_hash: string }[];
  }>();
  const baseMeta = listedJson.objects.find((item) => item.key === baseKey);
  expect(baseMeta).toBeDefined();

  const listedObjs = await (
    await current.machine('list', KEY, {
      method: 'POST',
      body: JSON.stringify({ prefix: 'objects/', cursor: '', page_size: 100 }),
      headers: { 'content-type': 'application/json' },
    })
  ).json<{ objects: { key: string; revision: string; size_bytes: number; content_hash: string }[] }>();
  const oldMeta = listedObjs.objects.find((item) => item.key === `objects/${oldHash}`);
  expect(oldMeta).toBeDefined();

  // Publishing .storage-cleanup/<id>.json in a create-only batch starts rolling cleanup into .storage-trash/.
  const cleanupId = 'kv-rolling-20261213t113500z';
  const cleanupDoc = bytes(
    JSON.stringify({
      format: 'storage-cleanup-v1',
      manifest_id: cleanupId,
      namespace: 'kv-copies',
      created_at: '2026-12-13T11:35:00Z',
      roots: [{ namespace: 'kv-copies', key: baseKey, revision: baseMeta?.revision ?? '' }],
      entries: [oldMeta],
    }),
  );
  expect(
    (await current.machine('content', KEY, batch([{ key: `.storage-cleanup/${cleanupId}.json`, data: cleanupDoc }])))
      .status,
  ).toBe(200);

  const trashedPath = `/namespaces/kv-copies/.storage-trash/${cleanupId}/objects/${oldHash}`;
  for (let attempt = 0; attempt < 100 && !current.provider.files.has(trashedPath); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  expect(current.provider.files.has(trashedPath)).toBe(true);
  expect(current.provider.files.has(`/namespaces/kv-copies/objects/${oldHash}`)).toBe(false);
  expect(current.provider.files.has(`/namespaces/kv-copies/objects/${keptHash}`)).toBe(true);

  // Moved back by the owner, the object stays: the next daily plan names it again, and its cleanup does not start.
  const restored = await current.ops('runOp', {
    run_id: `op-${new Date().toISOString().slice(0, 10)}-00000001`,
    op: 'restore_trash',
    target: 'kv-copies:' + cleanupId,
    until: null,
    reason: 'owner_decision',
    via: 'owner_home',
  });
  expect(restored).toMatchObject({ ok: { state: 'running' } });
  for (let attempt = 0; attempt < 100 && current.provider.files.has(trashedPath); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const secondId = 'kv-rolling-20261214t113500z';
  const secondDoc = bytes(new TextDecoder().decode(cleanupDoc).replaceAll(cleanupId, secondId));
  expect(
    (await current.machine('content', KEY, batch([{ key: `.storage-cleanup/${secondId}.json`, data: secondDoc }])))
      .status,
  ).toBe(200);
  const overview = await (
    await current.owner('overview')
  ).json<{ cleanup_batches?: { manifest_id: string; state: string }[] }>();
  expect(overview.cleanup_batches?.map(({ manifest_id, state }) => [manifest_id, state])).toEqual([
    [cleanupId, 'restored'],
  ]);
  expect(current.provider.files.has(`/namespaces/kv-copies/objects/${oldHash}`)).toBe(true);
}, 120_000);

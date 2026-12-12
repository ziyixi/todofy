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
});

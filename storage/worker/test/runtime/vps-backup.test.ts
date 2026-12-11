import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { HASH, harness } from './harness.ts';

const KEY = 'sto_' + 'v'.repeat(43);
const PREFIX = 'backups/2026-12-09T104000Z/';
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

async function counters(): Promise<Record<string, number>> {
  const answer = await current?.ops('status');
  if (answer === undefined || !('ok' in answer)) throw new Error('status rejected');
  return (answer.ok as { counters: Record<string, number> }).counters;
}

it('lets the VPS backup key create in its namespace only, and counts its newest backup', async () => {
  current = await harness(false, { vpsKey: KEY });
  await current.connect();
  const part = { key: PREFIX + 'synthetic/items/00001.ndjson.gz', data: bytes('synthetic part') };
  const created = await current.machine('content', KEY, batch([part]));
  expect(created.status).toBe(200);
  expect(current.provider.files.get('/namespaces/vps-copies/' + part.key)?.bytes).toEqual(part.data);
  // A part alone is no backup yet: only a committed manifest is.
  expect((await counters()).vps_backup_age_hours).toBeUndefined();
  const manifest = await current.machine(
    'content',
    KEY,
    batch([{ key: PREFIX + 'manifest.json', data: bytes('{"format":"vps-backup-v1"}') }]),
  );
  expect(manifest.status).toBe(200);
  expect((await counters()).vps_backup_age_hours).toBe(0);
  // No replacing PUT, whatever the key otherwise reaches; another key shape is no key at all.
  const put = await current.machine(`content?key=${encodeURIComponent(PREFIX + 'manifest.json')}`, KEY, {
    method: 'PUT',
    body: 'x',
    headers: { 'content-length': '1', 'if-none-match': '*' },
  });
  expect(put.status).toBe(403);
  // It reads its own backups back: a new server's installer restores the newest (personal-cloud restore).
  const read = await current.machine(`content?key=${encodeURIComponent(PREFIX + 'manifest.json')}`, KEY, {
    method: 'GET',
  });
  expect(read.status).toBe(200);
  expect(new TextDecoder().decode(await read.arrayBuffer())).toBe('{"format":"vps-backup-v1"}');
  expect((await current.machine('content', 'sto_' + 'w'.repeat(43), batch([part]))).status).toBe(401);
});

it('admits no key when none is configured', async () => {
  current = await harness();
  await current.connect();
  const response = await current.machine('content', KEY, batch([{ key: PREFIX + 'manifest.json', data: bytes('{}') }]));
  expect(response.status).toBe(401);
  expect((await counters()).vps_backup_age_hours).toBeUndefined();
});

it('copies a committed backup into its bucket, the parts and then the manifest, and reports the copy', async () => {
  current = await harness(false, { vpsKey: KEY });
  await current.connect();
  const parts = [1, 2].map((n) => ({
    key: `${PREFIX}synthetic/items/0000${String(n)}.ndjson.gz`,
    data: bytes(`synthetic part ${String(n)}`),
  }));
  const manifest = bytes(
    JSON.stringify({
      format: 'vps-backup-v1',
      databases: [{ name: 'synthetic' }],
      tables: [
        {
          name: 'synthetic/items',
          database: 'synthetic',
          table: 'items',
          columns: ['rowid', 'body'],
          rows: 2,
          parts: parts.map((part) => ({
            key: part.key,
            rows: 1,
            bytes: part.data.byteLength,
            sha256: createHash('sha256').update(part.data).digest('hex'),
          })),
        },
      ],
    }),
  );
  expect((await current.machine('content', KEY, batch(parts))).status).toBe(200);
  current.provider.listPages = [
    {
      entries: [{ '.tag': 'folder', name: PREFIX.slice('backups/'.length, -1) }],
      has_more: false,
      cursor: 'synthetic-backups',
    },
  ];
  expect(
    (await current.machine('content', KEY, batch([{ key: PREFIX + 'manifest.json', data: manifest }]))).status,
  ).toBe(200);
  const bucket = await current.backups();
  for (
    let attempt = 0;
    attempt < 100 && (await bucket.head('vps-copies/' + PREFIX + 'manifest.json')) === null;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  for (const { key, data } of [...parts, { key: PREFIX + 'manifest.json', data: manifest }]) {
    const object = await bucket.get('vps-copies/' + key);
    expect(object === null ? null : new Uint8Array(await object.arrayBuffer())).toEqual(data);
  }
  expect((await counters()).vps_copy_age_hours).toBe(0);
  // Dropbox keeps its backup as it was.
  expect(current.provider.files.get('/namespaces/vps-copies/' + PREFIX + 'manifest.json')?.bytes).toEqual(manifest);
});

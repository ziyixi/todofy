import { afterEach, expect, it } from 'vitest';
import { HASH, harness } from './harness.ts';

const KEY = 'sto_' + 'c'.repeat(43);
const VPS_KEY = 'sto_' + 'v'.repeat(43);
const PREFIX = 'backups/2026-12/2026-12-11T104700Z/';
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

async function status(): Promise<{ counters: Record<string, number>; signals: { code: string }[] }> {
  const answer = await current?.ops('status');
  if (answer === undefined || !('ok' in answer)) throw new Error('status rejected');
  return answer.ok as { counters: Record<string, number>; signals: { code: string }[] };
}

it('keeps the previous code writer in the code namespace during rotation', async () => {
  const previous = 'sto_' + 'p'.repeat(43);
  current = await harness(false, { vpsKey: VPS_KEY, codeKey: KEY, previousCodeKey: previous });
  await current.connect();
  const part = { key: PREFIX + 'part.bin', data: bytes('part') };
  expect((await current.machine('content', previous, batch([part]))).status).toBe(200);
  expect(current.provider.files.has('/namespaces/code-copies/' + part.key)).toBe(true);
  expect(current.provider.files.has('/namespaces/vps-copies/' + part.key)).toBe(false);
});

it('lets the code backup key create in its own namespace only, and counts its newest run and drill', async () => {
  current = await harness(false, { vpsKey: VPS_KEY, codeKey: KEY });
  await current.connect();
  const part = { key: PREFIX + 'todofy/full-0000.part', data: bytes('synthetic bundle part') };
  expect((await current.machine('content', KEY, batch([part]))).status).toBe(200);
  expect(current.provider.files.get('/namespaces/code-copies/' + part.key)?.bytes).toEqual(part.data);
  expect(current.provider.files.has('/namespaces/vps-copies/' + part.key)).toBe(false);
  // A part alone is no backup yet: only a committed manifest is, and only a drill marker is a drill.
  expect((await status()).counters.code_backup_age_hours).toBeUndefined();
  const manifest = await current.machine(
    'content',
    KEY,
    batch([{ key: PREFIX + 'manifest.json', data: bytes('{"format":"code-backup-v1"}') }]),
  );
  expect(manifest.status).toBe(200);
  expect((await status()).counters.code_backup_age_hours).toBe(0);
  expect((await status()).counters.code_drill_age_hours).toBeUndefined();
  const drill = await current.machine(
    'content',
    KEY,
    batch([{ key: 'drills/2026/2026-12-11T104700Z.json', data: bytes('{"format":"code-drill-v1"}') }]),
  );
  expect(drill.status).toBe(200);
  const after = await status();
  expect(after.counters.code_drill_age_hours).toBe(0);
  expect(after.signals.map((signal) => signal.code)).not.toContain('code_backup_stale');
  // The VPS's commit clock is its own: a code run is no VPS backup.
  expect(after.counters.vps_backup_age_hours).toBeUndefined();
  // No replacing PUT; it reads its own objects back for the drill.
  const put = await current.machine(`content?key=${encodeURIComponent(PREFIX + 'manifest.json')}`, KEY, {
    method: 'PUT',
    body: 'x',
    headers: { 'content-length': '1', 'if-none-match': '*' },
  });
  expect(put.status).toBe(403);
  const read = await current.machine(`content?key=${encodeURIComponent(part.key)}`, KEY, { method: 'GET' });
  expect(read.status).toBe(200);
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(part.data);
});

it('admits no code key when none is configured', async () => {
  current = await harness();
  await current.connect();
  const response = await current.machine('content', KEY, batch([{ key: PREFIX + 'manifest.json', data: bytes('{}') }]));
  expect(response.status).toBe(401);
  expect((await status()).counters.code_backup_age_hours).toBeUndefined();
});

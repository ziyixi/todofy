/** Storage's off-site export is a read-only view of a completed local backup. Synthetic rows and objects only. */
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { copyFacts, runCopy } from '@ziyixi/backup-copy';
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { partKey, storePart, sha256Hex } from '@ziyixi/backup-kit';
import { MANIFEST } from '../src/backup.ts';
import { exportCopy, checkCopy } from '../src/copy-source.ts';
import {
  MemoryBucket,
  backupJob as daily,
  closeStores,
  json,
  seed,
  stateStore,
  partLines,
  type Manifest,
  type StateStore,
} from './backup-fixture.ts';

const SLOT = Date.parse('2026-11-28T06:13:00Z');
const PREFIX = 'backups/2026-11-28T061300Z/';
afterEach(closeStores);

async function exportToDropbox(source: StateStore, bucket: MemoryBucket) {
  const copies = new FakeBackupObjects();
  const deps = exportCopy(source.storage, bucket.bucket, copies);
  for (let steps = 0, at = SLOT + 60_000; steps < 30 && Number.isFinite(at); steps++) {
    at = await runCopy(deps, at);
    if (copyFacts(deps).status === 'ok') break;
  }
  return { copies, facts: copyFacts(deps) };
}

it('keeps local backup bytes intact and never exports a usable digest, pending authorization or connection state', async () => {
  const original = stateStore();
  const bucket = new MemoryBucket();
  seed(original, 20);
  const hashes = original.store.activeDigests();
  await daily(original, bucket, SLOT);
  const before = structuredClone(bucket.objects);
  const first = original.store.clients('', 1)[0];
  if (!first) throw new Error('missing synthetic client');
  original.store.revokeClient(first.id);
  const { copies, facts } = await exportToDropbox(original, bucket);
  expect(facts.status).toBe('ok');
  expect(copies.objects.has(PREFIX + MANIFEST)).toBe(true);
  const sensitive = [
    ...hashes,
    'synthetic-private-refresh',
    'synthetic-private-verifier',
    'syntheticappkey',
    'synthetic-cursor',
    String(original.store.get('cursor_key')),
  ];
  const decoder = new TextDecoder();
  for (const { bytes } of copies.objects.values()) {
    const content = decoder.decode(bytes[0] === 0x1f ? gunzipSync(bytes) : bytes);
    expect(sensitive.some((value) => content.includes(value))).toBe(false);
  }
  expect(bucket.objects).toEqual(before);
  expect(json<Manifest>(bucket, PREFIX + MANIFEST).tables.find((t) => t.name === 'clients')?.rows).toBe(hashes.length);
});

it('checks every split client and metadata part, including a part with nothing safe to export', async () => {
  const original = stateStore(),
    bucket = new MemoryBucket();
  seed(original, 25);
  await daily(original, bucket, SLOT);
  const manifest = json<Manifest>(bucket, PREFIX + MANIFEST);
  for (const table of manifest.tables.filter((t) => t.name === 'clients' || t.name === 'metadata')) {
    const lines = table.parts.flatMap((p) => partLines(bucket, p));
    expect(lines.length).toBeGreaterThan(1);
    table.parts = await Promise.all(
      lines.map((line, index) => storePart(bucket.bucket, partKey(PREFIX, 'tables/' + table.name, index + 1), [line])),
    );
    table.bytes = table.parts.reduce((n, p) => n + p.bytes, 0);
  }
  await bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
  await expect(checkCopy(original.storage, bucket.bucket, PREFIX)).rejects.toThrow();
  const { copies, facts } = await exportToDropbox(original, bucket);
  expect(facts.status).toBe('ok');
  const pulled = new MemoryBucket();
  for (const [key, obj] of copies.objects) await pulled.put(key, obj.bytes);
  await checkCopy(original.storage, pulled.bucket, PREFIX);
  const out = json<Manifest>(pulled, PREFIX + MANIFEST);
  for (const table of out.tables) {
    expect(table.bytes).toBe(table.parts.reduce((n, p) => n + p.bytes, 0));
    expect(table.rows).toBe(table.parts.reduce((n, p) => n + p.rows, 0));
    for (const part of table.parts) {
      const data = new Uint8Array(pulled.objects.get(part.key)?.data ?? []);
      expect(data.length).toBe(part.bytes);
      expect((await sha256Hex(data)) === part.sha256).toBe(true);
      if (table.name === 'clients') {
        const row = JSON.parse(gunzipSync(data).toString().trim()) as unknown[];
        expect(row[4] === 'disabled:' + String(row[0]) && row[6] === 1).toBe(true);
      }
    }
  }
  expect(out.tables.find((t) => t.name === 'clients')?.parts.length).toBe(3);
  expect(out.tables.find((t) => t.name === 'metadata')?.parts.length).toBeLessThan(
    manifest.tables.find((t) => t.name === 'metadata')?.parts.length ?? 0,
  );
});

it('rejects a manifest whose ordinary part and table row counts agree with each other but not the bytes', async () => {
  const original = stateStore(),
    bucket = new MemoryBucket();
  seed(original, 20);
  await daily(original, bucket, SLOT);
  const manifest = json<Manifest>(bucket, PREFIX + MANIFEST);
  const table = manifest.tables.find((item) => item.name === 'usage_daily');
  const part = table?.parts[0];
  if (!part) throw new Error('missing synthetic rows');
  part.rows++;
  table.rows++;
  await bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
  const { copies, facts } = await exportToDropbox(original, bucket);
  expect(facts.status).not.toBe('ok');
  expect(copies.objects.has(PREFIX + MANIFEST)).toBe(false);
});

it('rejects corrupt client parts and manifests referring to another table before any complete copy appears', async () => {
  for (const forged of [false, true]) {
    const original = stateStore();
    const bucket = new MemoryBucket();
    seed(original, 20);
    await daily(original, bucket, SLOT);
    const manifest = json<Manifest>(bucket, PREFIX + MANIFEST);
    const clients = manifest.tables.find((t) => t.name === 'clients');
    const part = clients?.parts[0];
    const raw = part && bucket.objects.get(part.key);
    if (!clients || !raw) throw new Error('missing synthetic client part');
    if (forged) {
      clients.name = 'usage_daily';
      await bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
    } else {
      raw.data[0] = 0;
    }
    const { copies, facts } = await exportToDropbox(original, bucket);
    expect(facts.status).not.toBe('ok');
    expect(copies.objects.has(PREFIX + MANIFEST)).toBe(false);
  }
});

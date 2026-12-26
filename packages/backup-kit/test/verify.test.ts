/**
 * The shared verification steps (src/verify.ts) over a bucket in memory: a manifest's checks, each part's, the bounded
 * steps, a run's end and what Ops reports. Each app's own tests run its run around these steps. Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { objectStorage, NOW } from './helpers.ts';
import { startCheck, runCheck, lastCheck, checkDue } from '../src/check.ts';
import {
  BACKUP_KEY,
  VERIFY_ERRORS,
  checkedParts,
  checkPart,
  MANIFEST,
  MAX_MANIFEST_BYTES,
  MAX_PARTS,
  PARTS_PER_STEP,
  readParts,
  startProgress,
  STEP_BYTES,
  verifyEnd,
  verifyOps,
  verifyStep,
  type CheckedPart,
} from '../src/index.ts';

const PREFIX = 'backups/2026-11-28T052300Z/';
const FORMAT = 'synthetic-backup-v1';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** The item at `index`, which the test put there. */
function item<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`no item ${index}`);
  return value;
}

/** R2's get as the steps use it: size, body.cancel, arrayBuffer and text; `failing` keys reject once. */
class Bucket {
  readonly objects = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly failing = new Set<string>();
  readonly reads: string[] = [];
  /** The keys whose whole body was read into memory. */
  readonly buffered: string[] = [];
  put(key: string, value: Uint8Array<ArrayBuffer> | string): void {
    this.objects.set(key, typeof value === 'string' ? new Uint8Array(new TextEncoder().encode(value)) : value);
  }
  get(key: string) {
    this.reads.push(key);
    if (this.failing.delete(key)) return Promise.reject(new Error('synthetic R2 failure'));
    const data = this.objects.get(key);
    if (data === undefined) return Promise.resolve(null);
    return Promise.resolve({
      size: data.byteLength,
      body: { cancel: () => Promise.resolve() },
      arrayBuffer: () => {
        this.buffered.push(key);
        return Promise.resolve(data.slice().buffer);
      },
      text: () => Promise.resolve(new TextDecoder().decode(data)),
    });
  }
  get bucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

/** A gzip part of `rows` lines and its manifest entry. */
function part(key: string, rows: number, pad = 0) {
  const lines = Array.from({ length: rows }, (_, row) => JSON.stringify([row + 1, 'x'.repeat(pad)])).join('\n');
  const data = new Uint8Array(gzipSync(rows ? `${lines}\n` : '', { level: pad ? 0 : 6 }));
  return { data, entry: { key, rows, bytes: data.byteLength, sha256: sha(data) } satisfies CheckedPart };
}
function family(...parts: ReturnType<typeof part>[]) {
  return {
    rows: parts.reduce((sum, item) => sum + item.entry.rows, 0),
    bytes: parts.reduce((sum, item) => sum + item.entry.bytes, 0),
    parts: parts.map((item) => item.entry),
  };
}
function backup(bucket: Bucket) {
  const a = part(`${PREFIX}tables/a/00001.ndjson.gz`, 3);
  const b = part(`${PREFIX}tables/b/00001.ndjson.gz`, 2);
  const kv = part(`${PREFIX}kv/00001.ndjson.gz`, 4);
  for (const item of [a, b, kv]) bucket.put(item.entry.key, item.data);
  const document = { format: FORMAT, tables: [family(a), family(b)], kv: family(kv) };
  bucket.put(PREFIX + MANIFEST, JSON.stringify(document));
  return { document, entries: [a, b, kv].map((item) => item.entry) };
}
const families = (manifest: Record<string, unknown>) =>
  Array.isArray(manifest.tables) ? [...(manifest.tables as unknown[]), manifest.kv] : undefined;

it('lists every family part in order and names what is wrong with a manifest', async () => {
  const bucket = new Bucket();
  const { document, entries } = backup(bucket);
  expect(await readParts(bucket.bucket, PREFIX, FORMAT, families)).toEqual(entries);
  const broken = (change: (copy: typeof document) => void) => {
    const copy = structuredClone(document);
    change(copy);
    return checkedParts(families(copy), PREFIX);
  };
  expect(checkedParts(undefined, PREFIX)).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      copy.kv.rows += 1;
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      copy.kv.parts = [];
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      const [first] = copy.tables;
      if (first) first.bytes -= 1;
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      const [first] = copy.tables;
      if (first) first.parts = [{ ...item(entries, 0), key: 'latest.json' }];
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      copy.kv.parts = [{ ...item(entries, 2), sha256: 'A'.repeat(64) }];
    }),
  ).toBe('manifest_invalid');
  const many = Array.from({ length: MAX_PARTS + 1 }, (_, index) => ({
    ...item(entries, 0),
    key: `${PREFIX}${String(index)}`,
  }));
  expect(checkedParts([{ rows: 0, bytes: 0, parts: many }], PREFIX)).toBe('too_many_parts');

  bucket.put(PREFIX + MANIFEST, JSON.stringify({ ...document, format: 'other-backup-v1' }));
  expect(await readParts(bucket.bucket, PREFIX, FORMAT, families)).toBe('manifest_invalid');
  bucket.put(PREFIX + MANIFEST, '[');
  expect(await readParts(bucket.bucket, PREFIX, FORMAT, families)).toBe('manifest_invalid');
  bucket.put(PREFIX + MANIFEST, new Uint8Array(MAX_MANIFEST_BYTES + 1));
  expect(await readParts(bucket.bucket, PREFIX, FORMAT, families)).toBe('manifest_invalid');
  expect(await readParts(bucket.bucket, 'backups/none/', FORMAT, families)).toBe('manifest_missing');
});

it('checks a part by its size, SHA-256 and lines', async () => {
  const bucket = new Bucket();
  const good = part(`${PREFIX}p1`, 3);
  bucket.put(good.entry.key, good.data);
  expect(await checkPart(bucket.bucket, good.entry)).toBeNull();
  expect(await checkPart(bucket.bucket, { ...good.entry, key: `${PREFIX}missing` })).toBe('part_missing');
  // A part of another size than the manifest's is never read into memory.
  bucket.buffered.length = 0;
  expect(await checkPart(bucket.bucket, { ...good.entry, bytes: good.entry.bytes + 1 })).toBe('sha256_mismatch');
  expect(bucket.buffered).toEqual([]);
  expect(await checkPart(bucket.bucket, { ...good.entry, sha256: '0'.repeat(64) })).toBe('sha256_mismatch');
  expect(await checkPart(bucket.bucket, { ...good.entry, rows: 4 })).toBe('rows_mismatch');
  const plain = new Uint8Array(new TextEncoder().encode('[1]\n'));
  bucket.put(`${PREFIX}plain`, plain);
  expect(
    await checkPart(bucket.bucket, { key: `${PREFIX}plain`, rows: 1, bytes: plain.byteLength, sha256: sha(plain) }),
  ).toBe('rows_mismatch');
  bucket.failing.add(good.entry.key);
  await expect(checkPart(bucket.bucket, good.entry)).rejects.toThrow('synthetic R2 failure');
});

it('takes bounded steps, checks every part after a problem and keeps the first code', async () => {
  const bucket = new Bucket();
  const parts = Array.from({ length: PARTS_PER_STEP + 5 }, (_, index) => part(`${PREFIX}p${String(index)}`, index % 3));
  for (const item of parts) bucket.put(item.entry.key, item.data);
  bucket.objects.delete(item(parts, 3).entry.key);
  bucket.put(item(parts, 7).entry.key, part('other', 9).data);
  const entries = parts.map((item) => item.entry);
  const progress = startProgress();
  expect(await verifyStep(bucket.bucket, entries, progress)).toBe(false);
  expect(progress.offset).toBe(PARTS_PER_STEP);
  expect(await verifyStep(bucket.bucket, entries, progress)).toBe(true);
  expect(progress).toMatchObject({
    offset: entries.length,
    code: 'part_missing',
    failures: { part_missing: 1, sha256_mismatch: 1 },
    counters: {
      parts: entries.length,
      failed_parts: 2,
      rows: entries.reduce((sum, entry) => sum + entry.rows, 0),
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    },
  });
  expect(verifyEnd(progress, null)).toEqual({
    code: 'part_missing',
    failures: { part_missing: 1, sha256_mismatch: 1 },
  });
  expect(verifyEnd(startProgress(), 'storage_error')).toEqual({
    code: 'storage_error',
    failures: { storage_error: 1 },
  });
});

it('reads at most STEP_BYTES a step after its first part, and a failed read keeps what was checked', async () => {
  const bucket = new Bucket();
  const big = Array.from({ length: 3 }, (_, index) =>
    part(`${PREFIX}big${String(index)}`, 1, (STEP_BYTES >> 1) + 1024),
  );
  for (const item of big) bucket.put(item.entry.key, item.data);
  const entries = big.map((item) => item.entry);
  const progress = startProgress();
  expect(await verifyStep(bucket.bucket, entries, progress)).toBe(false);
  expect(progress.offset).toBe(1);
  bucket.failing.add(item(entries, 1).key);
  await expect(verifyStep(bucket.bucket, entries, progress)).rejects.toThrow('synthetic R2 failure');
  expect(progress.offset).toBe(1);
  expect(await verifyStep(bucket.bucket, entries, progress)).toBe(false);
  expect(await verifyStep(bucket.bucket, entries, progress)).toBe(true);
  expect(progress).toMatchObject({ code: null, counters: { parts: 3, failed_parts: 0 } });
});

it('reports the last verification to Ops', () => {
  expect(verifyOps(null)).toEqual({ counters: {}, signals: [] });
  const passed = { finished_at: 2, backup_at: 1, code: null, failures: {} };
  expect(verifyOps(passed)).toEqual({
    counters: { backup_verify_at_ms: 2, backup_verify_ok: 1, backup_verify_backup_at_ms: 1 },
    signals: [],
  });
  const failed = { ...passed, code: 'rows_mismatch', failures: { rows_mismatch: 2 } };
  expect(verifyOps(failed).counters.backup_verify_ok).toBe(0);
  expect(verifyOps(failed).signals).toEqual([{ code: 'backup_verify_failed', metrics: { rows_mismatch: 2 } }]);
});

it('resets consecutive failures after a successful page of verification', async () => {
  const { storage } = objectStorage('');
  storage.kv.put(BACKUP_KEY, { last_key: PREFIX, last_backup_at: NOW });
  const bucket = new Bucket();
  const parts = Array.from({ length: PARTS_PER_STEP + 1 }, (_, i) => part(PREFIX + 'parts/' + String(i), 1));
  for (const value of parts) bucket.put(value.entry.key, value.data);
  const key = PREFIX + MANIFEST;
  bucket.put(key, JSON.stringify({ format: FORMAT, tables: [family(...parts)], kv: family() }));
  startCheck(storage, 'verify', NOW);
  const step = async (fails: boolean) => {
    if (fails) bucket.failing.add(key);
    await runCheck(
      storage,
      bucket.bucket,
      { format: FORMAT, families },
      checkDue(storage, bucket.bucket),
      () => undefined,
    );
  };
  for (let i = 1; i < VERIFY_ERRORS; i++) await step(true);
  await step(false);
  expect(lastCheck(storage)).toBeNull();
  await step(true);
  expect(lastCheck(storage)).toBeNull();
  await step(false);
  expect(lastCheck(storage)).toMatchObject({ code: null, counters: { parts: parts.length } });
});

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { MANIFEST_FORMAT } from '../src/cleanup.ts';
import { KV_MANIFEST_FORMAT, KV_NAMESPACE, type KvManifest } from '../src/kv-backup.ts';
import {
  buildKvDropboxCleanupManifest,
  KV_COPY_KEEP,
  KV_COPY_ROOT,
  KV_COPY_STALE_MS,
  kvCopyOps,
  kvCopyRetention,
  kvCopyState,
  kvCopyStep,
  kvCopyWanted,
  planKvRetention,
  type KvCopyBucket,
  type KvCopySource,
  type KvSourceFile,
} from '../src/kv-copy.ts';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const HOUR = 3_600_000;
const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

class NodeDigestStream extends WritableStream<ArrayBufferView> {
  readonly digest: Promise<ArrayBuffer>;
  constructor() {
    const hash = createHash('sha256');
    const digest = Promise.withResolvers<ArrayBuffer>();
    super({
      write(chunk: ArrayBufferView) {
        hash.update(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      },
      close() {
        digest.resolve(new Uint8Array(hash.digest()).buffer);
      },
    });
    this.digest = digest.promise;
  }
}

class NodeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > length) throw new TypeError('too many bytes');
        controller.enqueue(chunk);
      },
      flush() {
        if (seen !== length) throw new TypeError('too few bytes');
      },
    });
  }
}

beforeAll(() => {
  Object.defineProperty(crypto, 'DigestStream', { value: NodeDigestStream, configurable: true });
  Object.defineProperty(globalThis, 'FixedLengthStream', { value: NodeFixedLengthStream, configurable: true });
});

afterAll(() => {
  Reflect.deleteProperty(crypto, 'DigestStream');
  Reflect.deleteProperty(globalThis, 'FixedLengthStream');
});

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    map,
    kv: {
      get: (key: string) => map.get(key),
      put: (key: string, value: unknown) => {
        map.set(key, structuredClone(value));
      },
    } as unknown as Pick<DurableObjectStorage['kv'], 'get' | 'put'>,
  };
}

function memoryBucket() {
  const map = new Map<string, Uint8Array>();
  let puts = 0;
  const bucket: KvCopyBucket = {
    head: (key) => Promise.resolve(map.has(key) ? ({ key } as R2Object) : null),
    get: (key) => {
      const data = map.get(key);
      if (data === undefined) return Promise.resolve(null);
      return Promise.resolve({
        key,
        text: () => Promise.resolve(new TextDecoder().decode(data)),
        arrayBuffer: () => Promise.resolve(data.slice().buffer),
      } as unknown as R2ObjectBody);
    },
    put: async (key, value) => {
      puts += 1;
      let data: Uint8Array;
      if (value instanceof ReadableStream) {
        data = new Uint8Array(await new Response(value).arrayBuffer());
      } else if (value instanceof Uint8Array) {
        data = value.slice();
      } else if (typeof value === 'string') {
        data = bytes(value);
      } else {
        data = new Uint8Array();
      }
      map.set(key, data);
      return { key } as R2Object;
    },
    list: ({ prefix = '' } = {}) => {
      const objects = [...map.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key }) as R2Object);
      return Promise.resolve({ objects, delimitedPrefixes: [], truncated: false } as unknown as R2Objects);
    },
    delete: (keys) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) map.delete(key);
      return Promise.resolve();
    },
  };
  return { map, bucket, puts: () => puts };
}

function memorySource() {
  const files = new Map<string, Uint8Array>();
  let opens = 0;
  const toList = (prefix: string): KvSourceFile[] =>
    [...files.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, data]) => ({
        key,
        revision: 'rev-' + key,
        sizeBytes: data.byteLength,
        contentHash: sha256(data),
      }));
  const source: KvCopySource = {
    listManifests: () => Promise.resolve(toList('manifests/')),
    listObjects: () => Promise.resolve(toList('objects/')),
    open: (key) => {
      opens += 1;
      const data = files.get(key);
      if (data === undefined) return Promise.resolve(null);
      return Promise.resolve(
        new ReadableStream({
          start(controller) {
            controller.enqueue(data);
            controller.close();
          },
        }),
      );
    },
  };
  return { files, source, opens: () => opens };
}

describe('deduplicated R2 copy (kvCopyStep)', () => {
  it('stores shared content-addressed objects only once across multiple base manifests', async () => {
    const { kv } = memoryKv();
    const { map, bucket, puts } = memoryBucket();
    const { files, source, opens } = memorySource();

    const shared = bytes('shared-kv-blob-payload');
    const sharedHash = sha256(shared);
    const diff1 = bytes('day-1-unique-segment');
    const diff1Hash = sha256(diff1);
    const diff2 = bytes('day-2-unique-segment');
    const diff2Hash = sha256(diff2);

    files.set(`objects/${sharedHash}`, shared);
    files.set(`objects/${diff1Hash}`, diff1);
    files.set(`objects/${diff2Hash}`, diff2);

    const m1Key = 'manifests/2026-12-10T040000Z-base.json';
    files.set(
      m1Key,
      bytes(
        JSON.stringify({
          format: KV_MANIFEST_FORMAT,
          kind: 'base',
          created_at: '2026-12-10T04:00:00Z',
          objects: [
            { key: `objects/${sharedHash}`, sha256: sharedHash, bytes: shared.byteLength },
            { key: `objects/${diff1Hash}`, sha256: diff1Hash, bytes: diff1.byteLength },
          ],
        }),
      ),
    );
    kvCopyWanted(kv, NOW);
    await kvCopyStep({ kv, source, bucket }, NOW);
    expect(kvCopyState(kv)?.copied).toBe(m1Key);
    expect(puts()).toBe(3); // shared + diff1 + m1

    const putsAfterFirst = puts();
    const opensAfterFirst = opens();
    const m2Key = 'manifests/2026-12-11T040000Z-base.json';
    files.set(
      m2Key,
      bytes(
        JSON.stringify({
          format: KV_MANIFEST_FORMAT,
          kind: 'base',
          created_at: '2026-12-11T04:00:00Z',
          objects: [
            { key: `objects/${sharedHash}`, sha256: sharedHash, bytes: shared.byteLength },
            { key: `objects/${diff2Hash}`, sha256: diff2Hash, bytes: diff2.byteLength },
          ],
        }),
      ),
    );
    kvCopyWanted(kv, NOW + HOUR);
    await kvCopyStep({ kv, source, bucket }, NOW + HOUR);
    expect(kvCopyState(kv)?.copied).toBe(m2Key);
    // Shared object was skipped via bucket.head(): only diff2 + m2 were put!
    expect(puts() - putsAfterFirst).toBe(2);
    // Opens on second copy: 2 manifest reads (plan + step) + 1 unique object (shared was never opened!).
    expect(opens() - opensAfterFirst).toBe(3);
    expect(map.has(`${KV_COPY_ROOT}objects/${sharedHash}`)).toBe(true);
    expect(map.has(`${KV_COPY_ROOT}objects/${diff2Hash}`)).toBe(true);
  });
});

describe('retention and cloud-side Dropbox cleanup planner', () => {
  it('keeps newest KV_COPY_KEEP bases, pinned base, active deltas, and union of referenced objects', async () => {
    const { map, bucket } = memoryBucket();
    const sharedHash = '1'.repeat(64);
    const orphanHash = '9'.repeat(64);
    await bucket.put(`${KV_COPY_ROOT}objects/${sharedHash}`, 'shared');
    await bucket.put(`${KV_COPY_ROOT}objects/${orphanHash}`, 'orphan');

    const baseKeys: string[] = [];
    for (let day = 1; day <= KV_COPY_KEEP + 3; day += 1) {
      const key = `manifests/2026-12-${String(day).padStart(2, '0')}T040000Z-base.json`;
      const uniqueHash = day.toString(16).padStart(64, '0');
      baseKeys.push(key);
      await bucket.put(`${KV_COPY_ROOT}objects/${uniqueHash}`, `d${String(day)}`);
      await bucket.put(
        KV_COPY_ROOT + key,
        JSON.stringify({
          format: KV_MANIFEST_FORMAT,
          kind: 'base',
          created_at: `2026-12-${String(day).padStart(2, '0')}T04:00:00Z`,
          objects: [
            { key: `objects/${sharedHash}`, sha256: sharedHash, bytes: 6 },
            { key: `objects/${uniqueHash}`, sha256: uniqueHash, bytes: 2 },
          ],
        }),
      );
    }
    // Pin day 1 (oldest); day 2 and day 3 should be deleted along with their unique blobs and orphanHash.
    const deleted = await kvCopyRetention(bucket, baseKeys[0]);
    expect(deleted).toEqual([baseKeys[1], baseKeys[2]]);
    expect(map.has(KV_COPY_ROOT + (baseKeys[0] ?? ''))).toBe(true);
    expect(map.has(`${KV_COPY_ROOT}objects/${sharedHash}`)).toBe(true);
    expect(map.has(`${KV_COPY_ROOT}objects/${(1).toString(16).padStart(64, '0')}`)).toBe(true);
    expect(map.has(`${KV_COPY_ROOT}objects/${(2).toString(16).padStart(64, '0')}`)).toBe(false);
    expect(map.has(`${KV_COPY_ROOT}objects/${orphanHash}`)).toBe(false);
  });

  it('never deletes objects if a kept manifest cannot be read', () => {
    const plan = planKvRetention({
      completeBases: ['manifests/2026-12-01T040000Z-base.json', 'manifests/2026-12-02T040000Z-base.json'],
      incompleteBases: [],
      deltas: [],
      allObjectKeys: ['objects/' + 'a'.repeat(64)],
      referencedByManifest: new Map(),
      keep: 7,
    });
    expect(plan.deleteObjects).toEqual([]);
  });

  it('builds a valid storage-cleanup-v1 manifest for expired Dropbox bases and unreferenced objects', () => {
    const manifests: KvSourceFile[] = [];
    const objects: KvSourceFile[] = [];
    const parsed = new Map<string, KvManifest>();
    for (let day = 1; day <= 9; day += 1) {
      const mKey = `manifests/2026-12-${String(day).padStart(2, '0')}T040000Z-base.json`;
      const hash = day.toString(16).padStart(64, '0');
      manifests.push({ key: mKey, revision: `rm-${String(day)}`, sizeBytes: 100, contentHash: 'h' });
      objects.push({ key: `objects/${hash}`, revision: `ro-${String(day)}`, sizeBytes: 50, contentHash: 'h' });
      parsed.set(mKey, {
        format: KV_MANIFEST_FORMAT,
        kind: 'base',
        created_at: `2026-12-${String(day).padStart(2, '0')}T04:00:00Z`,
        base_manifest: null,
        objects: [{ key: `objects/${hash}`, sha256: hash, bytes: 50 }],
      });
    }
    const manifest = buildKvDropboxCleanupManifest({
      manifests,
      objects,
      parsedManifests: parsed,
      keep: 7,
      pinned: undefined,
      now: NOW,
    });
    expect(manifest).not.toBeNull();
    expect(manifest?.format).toBe(MANIFEST_FORMAT);
    expect(manifest?.namespace).toBe(KV_NAMESPACE);
    expect(manifest?.roots).toEqual([
      { namespace: KV_NAMESPACE, key: 'manifests/2026-12-09T040000Z-base.json', revision: 'rm-9' },
    ]);
    expect(manifest?.entries.map((entry) => entry.key)).toEqual([
      'manifests/2026-12-01T040000Z-base.json',
      'manifests/2026-12-02T040000Z-base.json',
      `objects/${(1).toString(16).padStart(64, '0')}`,
      `objects/${(2).toString(16).padStart(64, '0')}`,
    ]);
  });

  it('reports kv_copy_age_hours and warns when copy lags committed backup', () => {
    expect(kvCopyOps(null, NOW, NOW)).toEqual({ counters: {}, signals: [] });
    const stale = kvCopyOps(
      {
        since: NOW - KV_COPY_STALE_MS - HOUR,
        at: NOW - KV_COPY_STALE_MS - HOUR,
        copied: 'm1',
        run: null,
        errors: 0,
        due: NOW,
      },
      NOW - HOUR,
      NOW,
    );
    expect(stale.counters.kv_copy_age_hours).toBe(73);
    expect(stale.signals).toEqual([{ code: 'kv_copy_stale', severity: Severity.WARNING, metrics: { has_copy: 1 } }]);
  });
});

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { limited } from '@ziyixi/worker-kit/dependency';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { ListedFile } from '../src/copy-retention.ts';
import { DRILL_KEY } from '../src/drill.ts';
import { KV_APP, KV_MANIFEST_FORMAT } from '../src/kv-backup.ts';
import {
  KV_COPY_KEEP,
  KV_COPY_ROOT,
  KV_COPY_STALE_MS,
  kvCopyOps,
  kvCopyRetention,
  kvCopyState,
  kvCopyStep,
  kvCopyWanted,
  kvDropboxSource,
  planKvRetention,
  type KvCopyBucket,
  type KvCopySource,
  type KvSourceFile,
} from '../src/kv-copy.ts';
import { retryDelay } from '../src/vps-copy.ts';
import { MemoryDropbox } from './retention-fakes.ts';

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
    head: (key) => Promise.resolve(map.has(key) ? { key } : null),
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
    },
    // Four keys a page, so that every listing takes several.
    list: ({ prefix = '', cursor = '' } = {}) => {
      const left = [...map.keys()].filter((key) => key.startsWith(prefix) && key > cursor).sort();
      const objects = left.slice(0, 4).map((key) => ({ key }));
      const truncated = left.length > 4;
      return Promise.resolve({
        objects,
        delimitedPrefixes: [],
        truncated,
        ...(truncated ? { cursor: objects.at(-1)?.key } : {}),
      } as unknown as R2Objects);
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
  it('keeps the object due if the bucket stops reading, then finishes the same manifest', async () => {
    const { kv } = memoryKv();
    const { bucket } = memoryBucket();
    const { files, source } = memorySource();
    const data = bytes('synthetic content');
    const hash = sha256(data);
    const key = 'objects/' + hash;
    const manifest = 'manifests/2026-12-10T040000Z-base.json';
    files.set(key, data);
    files.set(
      manifest,
      bytes(
        JSON.stringify({
          format: KV_MANIFEST_FORMAT,
          kind: 'base',
          created_at: '2026-12-10T04:00:00Z',
          objects: [{ key, sha256: hash, bytes: data.byteLength }],
        }),
      ),
    );
    const writing = Promise.withResolvers<undefined>();
    vi.spyOn(bucket, 'put').mockImplementationOnce(() => {
      writing.resolve(undefined);
      return new Promise<never>(() => undefined);
    });
    kvCopyWanted(kv, NOW);
    vi.useFakeTimers({ now: NOW });
    try {
      const step = kvCopyStep({ kv, source, bucket: limited('R2', bucket, 120_000) }, NOW);
      await writing.promise;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(kvCopyState(kv)).toMatchObject({ errors: 1, copied: null, run: { next: 0 } });
      await step;
    } finally {
      vi.useRealTimers();
    }
    await kvCopyStep({ kv, source, bucket }, kvCopyState(kv)?.due ?? NOW);
    expect(kvCopyState(kv)).toMatchObject({ errors: 0, copied: manifest, run: null });
  });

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

describe("the KV store's manifests in Dropbox (kvDropboxSource)", () => {
  const manifest = (day: number) => `manifests/2026-12-${String(day).padStart(2, '0')}T040000Z-base.json`;
  const listed = (key: string): ListedFile => ({
    key,
    revision: 'rev1',
    size_bytes: 1,
    content_hash: sha256(bytes(key)),
    modified_at: NOW,
  });

  it('are listed through every page; none is there before the first backup', async () => {
    const dropbox = new MemoryDropbox();
    const source = kvDropboxSource(dropbox);
    expect(await source.listManifests()).toEqual([]);
    for (let day = 1; day <= 5; day += 1) dropbox.add('kv-copies', listed(manifest(day)));
    dropbox.page = 2;
    expect((await source.listManifests()).map((file) => file.key)).toEqual([1, 2, 3, 4, 5].map(manifest));
  });

  it('are not taken as listed when Dropbox is out, a page is malformed or there are more pages than it reads', async () => {
    const dropbox = new MemoryDropbox();
    for (let day = 1; day <= 25; day += 1) dropbox.add('kv-copies', listed(manifest(day)));
    dropbox.page = 1;
    await expect(kvDropboxSource(dropbox).listManifests()).rejects.toThrow('TOO_MANY_OBJECTS');
    dropbox.page = 20;
    const json: MemoryDropbox['json'] = async (method, args) => {
      const answer = await dropbox.json(method, args);
      return method === 'files/list_folder/continue' ? { ...answer, entries: undefined } : answer;
    };
    await expect(kvDropboxSource({ json, download: dropbox.download }).listManifests()).rejects.toThrow(
      'PROVIDER_RESPONSE_INVALID',
    );
    // The copy tries again soon, and not a day later as after a listing that shows nothing new.
    dropbox.fail = new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'Synthetic outage.');
    const { kv } = memoryKv();
    const { bucket } = memoryBucket();
    kvCopyWanted(kv, NOW);
    await kvCopyStep({ kv, source: kvDropboxSource(dropbox), bucket }, NOW);
    expect(kvCopyState(kv)).toMatchObject({ errors: 1, at: null, due: NOW + retryDelay(1) });
  });
});

describe('retention and cloud-side Dropbox cleanup planner', () => {
  /** A manifest of `name`'s own object, `objects/<hash of name>`, and that object. */
  const store = async (bucket: KvCopyBucket, key: string, base?: string) => {
    const hash = sha256(bytes(key));
    await bucket.put(`${KV_COPY_ROOT}objects/${hash}`, key);
    const body = {
      format: KV_MANIFEST_FORMAT,
      kind: base === undefined ? 'base' : 'delta',
      created_at: '2026-12-01T04:00:00Z',
      ...(base === undefined ? {} : { base_manifest: base }),
      objects: [{ key: `objects/${hash}`, sha256: hash, bytes: key.length }],
    };
    await bucket.put(KV_COPY_ROOT + key, JSON.stringify(body));
    return [key, `objects/${hash}`];
  };
  const base = (day: number) => `manifests/2026-12-${String(day).padStart(2, '0')}T040000Z-base.json`;
  const delta = (day: number) => base(day).replace('040000Z-base', '050000Z-delta');

  it('keeps the deltas since the oldest kept base with their objects, and what it does not know', async () => {
    const { map, bucket } = memoryBucket();
    const has = (keys: string[]) => keys.map((key) => map.has(KV_COPY_ROOT + key));
    const days = Array.from({ length: KV_COPY_KEEP + 2 }, (_, index) => index + 1);
    const bases = await Promise.all(days.map((day) => store(bucket, base(day))));
    const deltas = await Promise.all(days.map((day) => store(bucket, delta(day), base(day))));
    // Manifests cut in the middle, an older one and one newer than the newest base; and names no backup writes.
    const cut = [base(2).replace('04', '06'), delta(28)];
    const foreign = ['objects/README', 'manifests/notes.txt'];
    for (const key of [...cut, ...foreign]) await bucket.put(KV_COPY_ROOT + key, '{"format":');
    expect(await kvCopyRetention(bucket)).toEqual([base(1), base(2), cut[0]]);
    for (const [index, keys] of [...bases, ...deltas].entries())
      expect(has(keys)).toEqual(index % days.length < 2 ? [false, false] : [true, true]);
    expect(has([...cut, ...foreign])).toEqual([false, true, true, true]);
  });

  it('keeps the drill-proven base when the copy of a newer one retires the others', async () => {
    const { kv } = memoryKv();
    const { map, bucket } = memoryBucket();
    const { files, source } = memorySource();
    for (let day = 1; day <= KV_COPY_KEEP + 1; day += 1) await store(bucket, base(day));
    const result = { at: NOW, ok: true, reason: null, backup: base(1) };
    kv.put(DRILL_KEY, { since: NOW, job: null, apps: { [KV_APP]: result } });
    files.set(
      base(20),
      bytes(JSON.stringify({ format: KV_MANIFEST_FORMAT, kind: 'base', created_at: '2026-12-20', objects: [] })),
    );
    kvCopyWanted(kv, NOW);
    await kvCopyStep({ kv, source, bucket }, NOW);
    expect(kvCopyState(kv)?.copied).toBe(base(20));
    const left = [...map.keys()].filter((key) => key.endsWith('-base.json')).sort();
    // The newest seven are day 20 and days 3 to 8.
    expect(left).toEqual([1, 3, 4, 5, 6, 7, 8, 20].map((day) => KV_COPY_ROOT + base(day)));
  });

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

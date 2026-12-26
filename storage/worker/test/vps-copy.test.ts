/**
 * The second copy of the VPS's backups (src/vps-copy.ts) in Node: a synthetic backup in a fake `vps-copies` source is
 * copied into a fake bucket that checks each object's SHA-256 as R2 does, in bounded steps, manifest last; failures
 * back off and resume from the same part; retention keeps the newest copies; Ops reports the age and a stale copy.
 * The workerd suite (test/runtime/vps-backup.test.ts) copies a committed backup through the real Alarm into R2.
 * Synthetic backups only.
 */
import { createHash } from 'node:crypto';
import { limited } from '@ziyixi/worker-kit/dependency';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRILL_KEY, type DrillSource, type DrillState } from '../src/drill.ts';
import { VPS_APP } from '../src/vps-backup.ts';
import {
  CHECK_MS,
  COPY_KEEP,
  COPY_ROOT,
  COPY_STALE_MS,
  COPY_STEP_PARTS,
  copyDue,
  copyOps,
  copyRetention,
  copyState,
  copyStep,
  copyWanted,
  ERROR_RETRY_MS,
  retryDelay,
  RETRY_MAX_MS,
  type CopyBucket,
  type VpsCopyState,
} from '../src/vps-copy.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Node lacks the Workers DigestStream and FixedLengthStream; the workerd suite runs the native ones. */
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
// Each copied or failed step logs one line; restoreMocks puts console back after each test.
let lines: Record<string, unknown>[] = [];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
});

const NOW = Date.parse('2026-12-10T11:30:00Z');
const PREFIX = 'backups/2026-12-10T112000Z/';
const OLDER = 'backups/2026-12-09T112000Z/';

function memoryKv() {
  const map = new Map<string, unknown>();
  const kv = {
    get: (key: string): unknown => map.get(key),
    put: (key: string, value: unknown): void => {
      map.set(key, structuredClone(value));
    },
  };
  return kv as unknown as Pick<DurableObjectStorage['kv'], 'get' | 'put'>;
}

const stream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

/** The Dropbox namespace: a backup of `parts` parts (manifest last), with failures to inject. */
class Source implements DrillSource {
  readonly objects = new Map<string, Uint8Array>();
  failOpens = 0;
  opened: string[] = [];

  add(prefix: string, parts: number): void {
    const keys = Array.from(
      { length: parts },
      (_, index) => `${prefix}newsletter/items/${String(index + 1).padStart(5, '0')}.ndjson.gz`,
    );
    const list = keys.map((key, index) => {
      const data = new TextEncoder().encode(`synthetic part ${String(index)}`);
      this.objects.set(key, data);
      return { key, rows: 1, bytes: data.byteLength, sha256: sha256(data) };
    });
    const manifest = {
      format: 'vps-backup-v1',
      databases: [{ name: 'newsletter' }],
      tables: [
        {
          name: 'newsletter/items',
          database: 'newsletter',
          table: 'items',
          columns: ['rowid', 'body'],
          rows: parts,
          parts: list,
        },
      ],
    };
    this.objects.set(prefix + 'manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
  }

  newest(): Promise<{ backup: string; manifest: Uint8Array } | null> {
    if (this.failOpens > 0) {
      this.failOpens--;
      return Promise.reject(new Error('synthetic provider failure'));
    }
    const backups = [...this.objects.keys()]
      .filter((key) => key.endsWith('/manifest.json'))
      .sort()
      .reverse();
    const key = backups[0];
    if (key === undefined) return Promise.resolve(null);
    return Promise.resolve({
      backup: key.slice(0, -'manifest.json'.length),
      manifest: this.objects.get(key) ?? new Uint8Array(),
    });
  }

  open(key: string): Promise<ReadableStream<Uint8Array> | null> {
    if (this.failOpens > 0) {
      this.failOpens--;
      return Promise.reject(new Error('synthetic provider failure'));
    }
    this.opened.push(key);
    const data = this.objects.get(key);
    return Promise.resolve(data === undefined ? null : stream(data));
  }
}

/** R2: a put with `sha256` reads the whole body and refuses it when its hash differs. */
class Bucket implements CopyBucket {
  readonly objects = new Map<string, Uint8Array>();

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<void> {
    if (!(value instanceof ReadableStream || value instanceof Uint8Array || typeof value === 'string'))
      throw new Error('unexpected synthetic value');
    const data =
      value instanceof ReadableStream
        ? new Uint8Array(await new Response(value).arrayBuffer())
        : typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value;
    if (typeof options?.sha256 === 'string' && sha256(data) !== options.sha256)
      throw new Error('put: The SHA-256 checksum you specified did not match');
    this.objects.set(key, data);
  }

  /** Seven keys a page, so that a listing takes several and a copy's keys lie on two. */
  list(options?: R2ListOptions): Promise<R2Objects> {
    const left = [...this.objects.keys()]
      .filter((key) => key.startsWith(options?.prefix ?? '') && key > (options?.cursor ?? ''))
      .sort();
    const objects = left.slice(0, 7).map((key) => ({ key }));
    const more = left.length > 7 ? { truncated: true, cursor: objects.at(-1)?.key } : { truncated: false };
    return Promise.resolve({ objects, ...more, delimitedPrefixes: [] } as unknown as R2Objects);
  }

  delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
    return Promise.resolve();
  }
}

function setup(parts = 3) {
  const kv = memoryKv();
  const source = new Source();
  source.add(PREFIX, parts);
  const bucket = new Bucket();
  copyWanted(kv, NOW);
  return { kv, source, bucket, deps: { kv, source, bucket }, state: () => copyState(kv) as VpsCopyState };
}

describe('the second copy of a VPS backup', () => {
  it('leaves an unanswered part at its cursor and completes the retry', async () => {
    const { deps, bucket, state } = setup(1);
    const writing = Promise.withResolvers<undefined>();
    vi.spyOn(bucket, 'put').mockImplementationOnce(() => {
      writing.resolve(undefined);
      return new Promise<never>(() => undefined);
    });
    vi.useFakeTimers({ now: NOW });
    try {
      const step = copyStep({ ...deps, bucket: limited('R2', bucket, 120_000) }, NOW);
      await writing.promise;
      await vi.advanceTimersByTimeAsync(119_999);
      expect(state().errors).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(state()).toMatchObject({ errors: 1, copied: null, run: { next: 0 } });
      await step;
    } finally {
      vi.useRealTimers();
    }
    await copyStep(deps, state().due);
    expect(state()).toMatchObject({ errors: 0, copied: PREFIX, run: null });
  });

  it('aborts the pipe instead of hanging when R2 rejects before reading the stream', async () => {
    const { deps, bucket, state } = setup(1);
    vi.spyOn(bucket, 'put').mockRejectedValueOnce(new Error('synthetic R2 rejection'));
    await copyStep(deps, NOW);
    expect(state()).toMatchObject({ errors: 1, copied: null, run: { next: 0 } });
    expect(lines.at(-1)).toMatchObject({ failed: 'provider_error', next: 0 });
    await copyStep(deps, state().due);
    expect(state()).toMatchObject({ errors: 0, copied: PREFIX, run: null });
  });

  it('copies every part under vps-copies/, the manifest last, and then waits for the next backup', async () => {
    const { deps, bucket, source, state } = setup(3);
    expect(copyDue(state())).toBe(NOW);
    await copyStep(deps, NOW);
    expect([...bucket.objects.keys()].sort()).toEqual([...source.objects.keys()].map((key) => COPY_ROOT + key).sort());
    for (const [key, data] of source.objects) expect(bucket.objects.get(COPY_ROOT + key)).toEqual(data);
    expect(state()).toMatchObject({ at: NOW, copied: PREFIX, run: null, errors: 0, due: NOW });
    expect(lines).toEqual([{ event: 'vps_copy', copied: PREFIX, parts: 3 }]);
    // The next step finds nothing newer: it looks again a day later, or at once on the next commit.
    await copyStep(deps, NOW + 1000);
    expect(state().due).toBe(NOW + 1000 + CHECK_MS);
    copyWanted(deps.kv, NOW + 2000);
    expect(state()).toMatchObject({ due: NOW + 2000, since: NOW, copied: PREFIX });
  });

  it('copies a large backup in bounded steps, each reading the manifest again', async () => {
    const { deps, bucket, source, state } = setup(COPY_STEP_PARTS + 4);
    await copyStep(deps, NOW);
    expect(state().run).toMatchObject({ prefix: PREFIX, parts: COPY_STEP_PARTS + 4, next: COPY_STEP_PARTS });
    expect(bucket.objects.has(COPY_ROOT + PREFIX + 'manifest.json')).toBe(false);
    source.opened = [];
    await copyStep(deps, NOW + 1000);
    expect(source.opened[0]).toBe(PREFIX + 'manifest.json');
    expect(source.opened).toHaveLength(1 + 4);
    expect(state()).toMatchObject({ copied: PREFIX, run: null });
    expect(bucket.objects.has(COPY_ROOT + PREFIX + 'manifest.json')).toBe(true);
  });

  it('retries a provider failure later from the same part, waiting longer each time', async () => {
    const { deps, bucket, source, state } = setup(COPY_STEP_PARTS + 2);
    await copyStep(deps, NOW);
    source.failOpens = 1;
    await copyStep(deps, NOW + 1000);
    expect(state()).toMatchObject({ errors: 1, due: NOW + 1000 + ERROR_RETRY_MS, run: { next: COPY_STEP_PARTS } });
    expect(lines.at(-1)).toEqual({
      event: 'vps_copy',
      failed: 'provider_error',
      prefix: PREFIX,
      next: COPY_STEP_PARTS,
    });
    // Not due yet: nothing happens.
    await copyStep(deps, NOW + 2000);
    expect(state().errors).toBe(1);
    expect(retryDelay(2)).toBe(2 * ERROR_RETRY_MS);
    expect(retryDelay(100)).toBe(RETRY_MAX_MS);
    await copyStep(deps, NOW + 1000 + ERROR_RETRY_MS);
    expect(state()).toMatchObject({ errors: 0, copied: PREFIX, run: null });
    expect(bucket.objects.size).toBe(COPY_STEP_PARTS + 2 + 1);
  });

  it('never writes the manifest of a copy whose part differs from it, and keeps trying that part', async () => {
    const { deps, bucket, source, state } = setup(2);
    const part = `${PREFIX}newsletter/items/00002.ndjson.gz`;
    source.objects.set(part, new TextEncoder().encode('synthetic part X'));
    await copyStep(deps, NOW);
    expect(lines.at(-1)).toMatchObject({ failed: 'sha256_mismatch', next: 1 });
    expect(state()).toMatchObject({ errors: 1, copied: null, run: { next: 1 } });
    expect(bucket.objects.has(COPY_ROOT + part)).toBe(false);
    expect(bucket.objects.has(COPY_ROOT + PREFIX + 'manifest.json')).toBe(false);
    // A longer body stops at its first extra byte.
    source.objects.set(part, new TextEncoder().encode('synthetic part 1 and more'));
    await copyStep(deps, NOW + ERROR_RETRY_MS);
    expect(lines.at(-1)).toMatchObject({ failed: 'size_mismatch' });
    // A part that is gone plans the copy again.
    source.objects.delete(part);
    await copyStep(deps, NOW + 10 * ERROR_RETRY_MS);
    expect(lines.at(-1)).toEqual({ event: 'vps_copy', failed: 'part_missing' });
    expect(state()).toMatchObject({ errors: 3, run: null, copied: null });
  });

  it('copies the newest backup only, and a newer one after it', async () => {
    const { deps, bucket, source, state } = setup(1);
    source.add(OLDER, 1);
    await copyStep(deps, NOW);
    expect(state().copied).toBe(PREFIX);
    expect([...bucket.objects.keys()].some((key) => key.startsWith(COPY_ROOT + OLDER))).toBe(false);
    const newer = 'backups/2026-12-11T112000Z/';
    source.add(newer, 1);
    copyWanted(deps.kv, NOW + CHECK_MS);
    await copyStep(deps, NOW + CHECK_MS);
    expect(state()).toMatchObject({ copied: newer, at: NOW + CHECK_MS });
  });
});

describe('the copies kept', () => {
  it('leaves the first incomplete copy alone while there is no complete copy', async () => {
    const bucket = new Bucket();
    const key = COPY_ROOT + 'backups/2026-12-01T112000Z/items/00001.ndjson.gz';
    await bucket.put(key, 'synthetic');
    expect(await copyRetention(bucket)).toEqual([]);
    expect(bucket.objects.has(key)).toBe(true);
  });

  it('keeps the newest complete copies and deletes older and incomplete ones', async () => {
    const bucket = new Bucket();
    const day = (n: number) => `backups/2026-12-${String(n).padStart(2, '0')}T112000Z/`;
    for (let n = 1; n <= COPY_KEEP + 2; n++) {
      await bucket.put(COPY_ROOT + day(n) + 'newsletter/items/00001.ndjson.gz', 'synthetic');
      if (n !== 2) await bucket.put(COPY_ROOT + day(n) + 'manifest.json', '{}');
    }
    // An incomplete copy newer than the newest complete one is a copy still running: it stays.
    await bucket.put(COPY_ROOT + day(20) + 'newsletter/items/00001.ndjson.gz', 'synthetic');
    await bucket.put('backups/2026-11-01T061300Z/manifest.json', '{}');
    const deleted = await copyRetention(bucket);
    expect(deleted).toEqual([day(1), day(2)]);
    const copies = new Set(
      [...bucket.objects.keys()]
        .filter((key) => key.startsWith(COPY_ROOT))
        .map((key) => key.split('/').slice(1, 3).join('/') + '/'),
    );
    expect([...copies].sort()).toEqual([...Array.from({ length: COPY_KEEP }, (_, i) => day(i + 3)), day(20)].sort());
    // Storage's own backups beside them are not the copies'.
    expect(bucket.objects.has('backups/2026-11-01T061300Z/manifest.json')).toBe(true);
  });

  it('keeps the drill-proven VPS copy alongside COPY_KEEP during copyStep retention', async () => {
    const { kv, deps, bucket } = setup(1);
    const day = (n: number) => `backups/2026-12-${String(n).padStart(2, '0')}T112000Z/`;
    for (let n = 1; n <= COPY_KEEP + 2; n++) {
      await bucket.put(COPY_ROOT + day(n) + 'newsletter/items/00001.ndjson.gz', 'synthetic');
      await bucket.put(COPY_ROOT + day(n) + 'manifest.json', '{}');
    }
    const proven = day(1);
    const drillState: DrillState = {
      since: NOW,
      job: null,
      apps: {
        [VPS_APP]: {
          at: NOW,
          ok: false,
          reason: 'sha256_mismatch',
          ok_at: NOW - 86_400_000,
          ok_backup: proven,
          backup: day(COPY_KEEP + 2),
          tables: 1,
          rows: 1,
          parts: 1,
          bytes: 10,
          duration_ms: 5,
        },
      },
    };
    kv.put(DRILL_KEY, drillState);
    // setup(1) already added PREFIX (day 10) to source; copying it triggers copyRetention over days 1..10.
    await copyStep(deps, NOW);
    expect(bucket.objects.has(COPY_ROOT + proven + 'manifest.json')).toBe(true);
    expect(bucket.objects.has(COPY_ROOT + day(2) + 'manifest.json')).toBe(false);
    expect(bucket.objects.has(COPY_ROOT + day(3) + 'manifest.json')).toBe(false);
    expect(bucket.objects.has(COPY_ROOT + PREFIX + 'manifest.json')).toBe(true);
  });
});

describe('the copy in Ops', () => {
  const base: VpsCopyState = { since: NOW, at: null, copied: null, run: null, errors: 0, due: NOW };

  it("reports the newest copy's age", () => {
    expect(copyOps(null, NOW, NOW)).toEqual({ counters: {}, signals: [] });
    expect(copyOps({ ...base, at: NOW - 5 * 3_600_000 }, NOW - 6 * 3_600_000, NOW).counters).toEqual({
      vps_copy_age_hours: 5,
    });
  });

  it('warns once a newer backup waited past the stale time', () => {
    const stale = { code: 'vps_copy_stale' };
    expect(copyOps(base, NOW + COPY_STALE_MS, NOW + COPY_STALE_MS).signals).toEqual([]);
    expect(copyOps(base, NOW + COPY_STALE_MS, NOW + COPY_STALE_MS + 1).signals).toEqual([
      { ...stale, metrics: { has_copy: 0 } },
    ]);
    const copied = { ...base, at: NOW };
    expect(copyOps(copied, NOW + 3 * CHECK_MS, NOW + COPY_STALE_MS + 1).signals).toEqual([
      { ...stale, metrics: { has_copy: 1 } },
    ]);
    // No newer backup: the VPS job stopped, which vps_backup_stale reports, not the copy.
    expect(copyOps(copied, NOW - 1000, NOW + 10 * COPY_STALE_MS).signals).toEqual([]);
  });
});

/**
 * The restore drills (src/drill.ts) in Node: planning every app's manifest shape, decoding rows, the step machine over
 * a synthetic source and an in-memory scratch (passes, each finding, provider retries, a part that fails mid-read),
 * the Ops counters and warnings, and the Dropbox source's reads. The workerd suite (test/runtime/drill.test.ts) runs a drill
 * through the real Alarm into the real scratch object. Synthetic backups only.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Code } from '@ziyixi/proto/rpc-status';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backupPrefix,
  CHECK_ONLY,
  CONTINUE_MS,
  DRILL_INTERVAL_MS,
  DRILL_KEY,
  DRILL_RETRY_MS,
  DRILL_STALE_MS,
  FIRST_BACKUP_MS,
  drillDue,
  drilledApps,
  drillOps,
  drillState,
  drillStep,
  dropboxSource,
  ERROR_RETRY_MS,
  MAX_PARTS,
  MAX_WIDTH,
  planOf,
  provenBackup,
  rowOf,
  STEP_PARTS,
  type DrillDeps,
  type DrillResult,
  type DrillSource,
  type DrillState,
  type OwnDrill,
  type Scratch,
} from '../src/drill.ts';
import type { Dropbox } from '../src/dropbox.ts';
import { failure } from '../src/errors.ts';

/** Node lacks the Workers DigestStream; the workerd suite runs the native one. */
class NodeDigestStream extends WritableStream<ArrayBufferView> {
  readonly digest: Promise<ArrayBuffer>;
  constructor(algorithm: string) {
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
    expect(algorithm).toBe('SHA-256');
    this.digest = digest.promise;
  }
}

beforeAll(() => {
  Object.defineProperty(crypto, 'DigestStream', { value: NodeDigestStream, configurable: true });
});
afterAll(() => {
  Reflect.deleteProperty(crypto, 'DigestStream');
});
// Each finished drill logs one line; restoreMocks puts console back after each test.
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

const NOW = Date.parse('2026-12-09T12:00:00Z');
const DAY = 86_400_000;
const PREFIX = 'backups/2026-12-09T052300Z/';
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const bytes = (text: string) => new TextEncoder().encode(text);

interface Part {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}
interface Fixture {
  objects: Map<string, Uint8Array>;
  manifest: Record<string, unknown>;
  /** The backup's prefix: PREFIX unless set. */
  backup?: string;
}

/** One gzip part of rows, stored under `key`. */
function part(objects: Map<string, Uint8Array>, key: string, rows: unknown[][]): Part {
  const data = new Uint8Array(gzipSync(rows.map((row) => JSON.stringify(row) + '\n').join('')));
  objects.set(key, data);
  return { key, rows: rows.length, bytes: data.byteLength, sha256: sha256(data) };
}

/** A backup like the apps write: two tables (one in two parts), the manifest last. */
function fixture(shape: 'top' | 'nested' = 'top'): Fixture {
  const objects = new Map<string, Uint8Array>();
  const notes = [
    part(objects, PREFIX + 'notes/00001.ndjson.gz', [
      [1, 'a', null],
      [2, 'b', 1.5],
    ]),
    part(objects, PREFIX + 'notes/00002.ndjson.gz', [[3, { blob: btoa('\u0001\u0002') }, { real: 'Infinity' }]]),
  ];
  const tags = [part(objects, PREFIX + 'tags/00001.ndjson.gz', [['x', 1]])];
  const tables = [
    { name: 'notes', columns: ['rowid', 'body', 'score'], rows: 3, parts: notes },
    { name: 'tags', columns: ['name', 'count'], rows: 1, parts: tags },
  ];
  const manifest =
    shape === 'top'
      ? { format: 'demo-backup-v1', tables }
      : { format: 'demo-d1-backup-v1', demo: { schema_version: '3', tables } };
  objects.set(PREFIX + 'manifest.json', bytes(JSON.stringify(manifest)));
  return { objects, manifest };
}

function setManifest(fixture: Fixture, manifest: Record<string, unknown>): void {
  fixture.manifest = manifest;
  fixture.objects.set((fixture.backup ?? PREFIX) + 'manifest.json', bytes(JSON.stringify(manifest)));
}

const SNAPSHOT = 'snapshots-v2/2026-12-09/0b6f6c2e-6d1a-4e0b-9a59-3f1c2d4e5a6b/';
const objectPath = (name: string) => `objects/${sha256(bytes(name))}.bin`;

/** A native snapshot like Mail Hero's copy holds: control and database files under its prefix, objects at the root. */
function snapshotFixture(): Fixture {
  const objects = new Map<string, Uint8Array>();
  const file = (path: string, kind: string, key = SNAPSHOT + path) => {
    const data = bytes(`synthetic ${path}`);
    objects.set(key, data);
    return { path, bytes: data.byteLength, sha256: sha256(data), kind };
  };
  const files = [
    file('control.json', 'control'),
    file('database/messages/0.json', 'database'),
    file(objectPath('mail-1'), 'object', objectPath('mail-1')),
    file(objectPath('mail-2'), 'object', objectPath('mail-2')),
  ];
  const manifest = { version: 2, format: 'mailhero.native-backup.v2', created_at: '2026-12-09T03:00:00Z', files };
  objects.set(SNAPSHOT + 'manifest.json', bytes(JSON.stringify(manifest)));
  return { objects, manifest, backup: SNAPSHOT };
}

/** The fixture's backup naming two files it shares with other backups, as Watch and the trace store write them. */
function evidenceFixture(): Fixture {
  const value = fixture();
  const objects = ['2026/12-07.gz', '2026/12-08.gz'].map((key) => {
    const data = bytes(`synthetic ${key}`);
    value.objects.set('evidence/' + key, data);
    return { key, sha256: sha256(data), bytes: data.byteLength };
  });
  setManifest(value, { ...value.manifest, evidence: { root: 'evidence/', objects, missing: [] } });
  return value;
}

/** A source over the fixture: `failOpen` failed opens first, `breakKey` errors mid-body once. */
function source(
  fixture: Fixture,
  options: { failOpen?: number; breakKey?: string } = {},
): DrillSource & { opened: string[] } {
  let failures = options.failOpen ?? 0;
  let broken = options.breakKey;
  const opened: string[] = [];
  return {
    opened,
    newest() {
      const backup = fixture.backup ?? PREFIX;
      const manifest = fixture.objects.get(backup + 'manifest.json');
      return Promise.resolve(manifest === undefined ? null : { backup, manifest });
    },
    open(key) {
      opened.push(key);
      if (failures > 0 && !key.endsWith('manifest.json')) {
        failures -= 1;
        return Promise.reject(new Error('UNAVAILABLE'));
      }
      const data = fixture.objects.get(key);
      if (data === undefined) return Promise.resolve(null);
      if (key === broken) {
        broken = undefined;
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(data.subarray(0, Math.floor(data.byteLength / 2)));
              controller.error(new Error('reset'));
            },
          }),
        );
      }
      return Promise.resolve(new Blob([data]).stream());
    },
  };
}

class MemoryScratch implements Scratch {
  readonly tables = new Map<number, unknown[][]>();
  check = 'ok';
  resets = 0;
  wipes = 0;
  drillReset() {
    this.resets += 1;
    this.tables.clear();
    return Promise.resolve();
  }
  drillLoad(table: number, width: number, rows: unknown[][]) {
    const held = this.tables.get(table) ?? [];
    for (const row of rows) {
      if (row.length !== width) return Promise.reject(new Error('BAD_REQUEST'));
      held.push(row);
    }
    this.tables.set(table, held);
    return Promise.resolve(held.length);
  }
  drillTrim(table: number, rows: number) {
    const held = this.tables.get(table);
    if (held !== undefined) held.length = Math.min(held.length, rows);
    return Promise.resolve();
  }
  drillCheck() {
    return Promise.resolve(this.check);
  }
  drillWipe() {
    this.wipes += 1;
    this.tables.clear();
    return Promise.resolve();
  }
}

/** The object's key-value storage: a value is stored and read as a copy, as the runtime serializes it. */
function memoryKv() {
  const map = new Map<string, unknown>();
  const kv = {
    get: (key: string) => structuredClone(map.get(key)),
    put: (key: string, value: unknown) => {
      map.set(key, structuredClone(value));
    },
  };
  return { map, kv: kv as DrillDeps['kv'] };
}

function deps(fixture: Fixture, options: { apps?: string[]; failOpen?: number; breakKey?: string } = {}) {
  const { map, kv } = memoryKv();
  const scratch = new MemoryScratch();
  const from = source(fixture, options);
  const value: DrillDeps = { kv, apps: options.apps ?? ['demo'], source: () => from, scratch };
  return { value, map, scratch, from, state: () => drillState(kv) };
}

/** Steps at each due time until no job runs; answers the time it ended. */
async function run(value: DrillDeps, start = NOW): Promise<number> {
  let now = start;
  await drillStep(value, now);
  for (let step = 0; step < 50; step += 1) {
    const job = drillState(value.kv)?.job ?? null;
    if (job === null) return now;
    now = job.due;
    await drillStep(value, now);
  }
  throw new Error('drill did not end');
}

const result = (state: DrillState | null, app = 'demo'): DrillResult | undefined => state?.apps[app];

describe('a manifest plan', () => {
  it('reads a top-level tables list, a list under one key, and a KV family', () => {
    const top = planOf(fixture().manifest, PREFIX);
    expect(top.tables).toEqual([
      { name: 'notes', width: 3, rows: 3 },
      { name: 'tags', width: 2, rows: 1 },
    ]);
    expect(top.parts.map((entry) => [entry.table, entry.rows])).toEqual([
      [0, 2],
      [0, 1],
      [1, 1],
    ]);
    expect(planOf(fixture('nested').manifest, PREFIX).tables).toHaveLength(2);
    const kv = planOf({ format: 'demo-backup-v1', tables: [], kv: { rows: 0, parts: [] } }, PREFIX);
    expect(kv.tables).toEqual([{ name: '__kv', width: 2, rows: 0, kv: true }]);
  });

  it('refuses a manifest that is not one, a part outside its backup, wrong sums and too much', () => {
    const good = fixture().manifest;
    const tables = good.tables as { parts: Part[] }[];
    const fail = (manifest: unknown) => {
      try {
        planOf(manifest, PREFIX);
      } catch (error) {
        return (error as { reason?: string }).reason;
      }
      return null;
    };
    expect(fail(null)).toBe('manifest_invalid');
    expect(fail({ ...good, format: 'Demo' })).toBe('manifest_invalid');
    expect(fail({ format: 'demo-backup-v1' })).toBe('format_unsupported');
    expect(fail({ format: 'demo-backup-v1', tables: [] })).toBe('manifest_invalid');
    expect(fail({ format: 'demo-backup-v1', a: { tables: [] }, b: { tables: [] } })).toBe('format_unsupported');
    const moved = {
      ...tables[1],
      parts: [{ ...tables[1]?.parts[0], key: 'backups/2026-12-08T052300Z/tags/00001.ndjson.gz' }],
    };
    expect(fail({ ...good, tables: [tables[0], moved] })).toBe('manifest_invalid');
    const escaped = { ...tables[1], parts: [{ ...tables[1]?.parts[0], key: PREFIX + '../x' }] };
    expect(fail({ ...good, tables: [tables[0], escaped] })).toBe('manifest_invalid');
    expect(fail({ ...good, tables: [{ ...tables[0], rows: 4 }, tables[1]] })).toBe('manifest_invalid');
    const wide = {
      name: 'wide',
      columns: Array.from({ length: MAX_WIDTH + 1 }, (_, index) => `c${String(index)}`),
      parts: [],
    };
    expect(fail({ ...good, tables: [wide] })).toBe('format_unsupported');
    const many = {
      name: 'many',
      columns: ['a'],
      parts: Array.from({ length: MAX_PARTS + 1 }, (_, index) => ({
        key: `${PREFIX}many/${String(index)}.ndjson.gz`,
        rows: 1,
        bytes: 1,
        sha256: '0'.repeat(64),
      })),
    };
    expect(fail({ ...good, tables: [many] })).toBe('too_large');
  });

  it("plans a native snapshot's files as check-only parts: objects at their shared path, the rest under its prefix", () => {
    const { manifest } = snapshotFixture();
    const plan = planOf(manifest, SNAPSHOT);
    expect(plan.tables).toEqual([]);
    expect(plan.parts.map((entry) => [entry.table, entry.key, entry.rows])).toEqual([
      [CHECK_ONLY, SNAPSHOT + 'control.json', 0],
      [CHECK_ONLY, SNAPSHOT + 'database/messages/0.json', 0],
      [CHECK_ONLY, objectPath('mail-1'), 0],
      [CHECK_ONLY, objectPath('mail-2'), 0],
    ]);
    const files = manifest.files as Record<string, unknown>[];
    const fail = (value: Record<string, unknown>, backup = SNAPSHOT) => {
      try {
        planOf(value, backup);
      } catch (error) {
        return (error as { reason?: string }).reason;
      }
      return null;
    };
    expect(fail(manifest, PREFIX)).toBe('manifest_invalid');
    expect(fail({ ...manifest, version: 1 })).toBe('manifest_invalid');
    expect(fail({ ...manifest, files: [] })).toBe('manifest_invalid');
    // An object file outside objects/, a control file posing as one, a path that climbs, a bad hash.
    expect(fail({ ...manifest, files: [{ ...files[2], path: 'mail.bin' }] })).toBe('manifest_invalid');
    expect(fail({ ...manifest, files: [{ ...files[0], path: objectPath('x') }] })).toBe('manifest_invalid');
    expect(fail({ ...manifest, files: [{ ...files[0], path: '../control.json' }] })).toBe('manifest_invalid');
    expect(fail({ ...manifest, files: [{ ...files[0], sha256: 'x' }] })).toBe('manifest_invalid');
    const many = Array.from({ length: MAX_PARTS + 1 }, () => files[0]);
    expect(fail({ ...manifest, files: many })).toBe('too_large');
  });

  it('plans the files a backup shares with others as check-only parts, as many as fit', () => {
    const { manifest } = evidenceFixture();
    const plan = planOf(manifest, PREFIX);
    expect(plan.tables).toHaveLength(2);
    expect(plan.parts.slice(3).map((entry) => [entry.table, entry.key, entry.rows])).toEqual([
      [CHECK_ONLY, 'evidence/2026/12-07.gz', 0],
      [CHECK_ONLY, 'evidence/2026/12-08.gz', 0],
    ]);
    const evidence = manifest.evidence as { root: string; objects: Record<string, unknown>[] };
    const [first] = evidence.objects;
    const fail = (section: unknown) => {
      try {
        planOf({ ...manifest, evidence: section }, PREFIX);
      } catch (error) {
        return (error as { reason?: string }).reason;
      }
      return null;
    };
    expect(fail([])).toBe('manifest_invalid');
    expect(fail({ ...evidence, root: 'backups/' })).toBe('manifest_invalid');
    expect(fail({ ...evidence, objects: [{ ...first, key: '../x' }] })).toBe('manifest_invalid');
    expect(fail({ ...evidence, objects: [{ ...first, sha256: 'x' }] })).toBe('manifest_invalid');
    expect(fail({ ...evidence, objects: [{ ...first, bytes: 33 << 20 }] })).toBe('too_large');
    // More files than a drill reads: the first ones, never a failed drill.
    const many = { ...evidence, objects: Array.from({ length: MAX_PARTS }, () => first) };
    expect(planOf({ ...manifest, evidence: many }, PREFIX).parts).toHaveLength(MAX_PARTS);
  });

  it('decodes each value form, and a KV row as its key and the value JSON', () => {
    const table = { name: 't', width: 5, rows: 1 };
    const row = rowOf(JSON.stringify([null, 'x', 2, { blob: btoa('\u0000ÿ') }, { real: '-Infinity' }]), table);
    expect(row.slice(0, 3)).toEqual([null, 'x', 2]);
    expect([...new Uint8Array(row[3] as ArrayBuffer)]).toEqual([0, 255]);
    expect(row[4]).toBe(-Infinity);
    expect([
      ...new Uint8Array(
        rowOf(JSON.stringify([{ base64: btoa('\u0007') }]), { name: 'w', width: 1, rows: 1 })[0] as ArrayBuffer,
      ),
    ]).toEqual([7]);
    expect(
      rowOf(JSON.stringify(['key', { nested: [1, true] }]), { name: '__kv', width: 2, rows: 1, kv: true }),
    ).toEqual(['key', '{"nested":[1,true]}']);
    for (const line of ['[1,2]', '{"a":1}', 'not json', JSON.stringify([1, 2, 3, 4, { other: 1 }])]) {
      expect(() => rowOf(line, table)).toThrow(/row_invalid/);
    }
  });
});

describe('a drill', () => {
  it('restores every part into the scratch, counts each table and passes, then wipes the scratch', async () => {
    const log = vi.mocked(console.log);
    const drill = deps(fixture());
    const end = await run(drill.value);
    expect(result(drill.state())).toMatchObject({
      ok: true,
      reason: null,
      ok_at: end,
      backup: PREFIX,
      tables: 2,
      rows: 4,
      parts: 3,
    });
    expect(drill.scratch.resets).toBe(1);
    expect(drill.scratch.wipes).toBe(1);
    expect(drill.scratch.tables.size).toBe(0);
    expect(drill.state()?.job).toBeNull();
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])) as unknown).toEqual({
      event: 'restore_drill',
      app: 'demo',
      ok: true,
      reason: null,
      tables: 2,
      parts: 3,
      bytes: expect.any(Number) as number,
    });
    // Nothing more is due for a month.
    expect(drillDue(drill.state(), ['demo'], end)).toBe(end + DRILL_INTERVAL_MS);
    await drillStep(drill.value, end + DAY);
    expect(result(drill.state())?.at).toBe(end);
  });

  it('passes a backup whose list sits under one key', async () => {
    const drill = deps(fixture('nested'));
    await run(drill.value);
    expect(result(drill.state())).toMatchObject({ ok: true, rows: 4 });
  });

  it('loads at most STEP_PARTS parts a step and reads the manifest again each step', async () => {
    const big = fixture();
    const parts = Array.from({ length: STEP_PARTS + 5 }, (_, index) =>
      part(big.objects, `${PREFIX}many/${String(index).padStart(5, '0')}.ndjson.gz`, [[index]]),
    );
    setManifest(big, { format: 'demo-backup-v1', tables: [{ name: 'many', columns: ['n'], parts }] });
    const drill = deps(big);
    await drillStep(drill.value, NOW);
    await drillStep(drill.value, NOW + CONTINUE_MS);
    expect(drill.state()?.job?.next).toBe(STEP_PARTS);
    expect(drill.scratch.tables.get(0)).toHaveLength(STEP_PARTS);
    await run(drill.value, NOW + 2 * CONTINUE_MS);
    expect(result(drill.state())).toMatchObject({ ok: true, rows: STEP_PARTS + 5, parts: STEP_PARTS + 5 });
    expect(drill.from.opened.filter((key) => key.endsWith('manifest.json'))).toHaveLength(2);
  });

  it('fails on a changed byte, a missing part, a short part, a changed manifest, a count or the integrity check', async () => {
    const cases: [string, (fixture: Fixture, scratch: MemoryScratch) => void][] = [
      [
        'sha256_mismatch',
        (backup) => {
          const key = PREFIX + 'tags/00001.ndjson.gz';
          const data = new Uint8Array(gzipSync('["y",1]\n'));
          const tables = backup.manifest.tables as { parts: Part[] }[];
          backup.objects.set(key, data);
          // Same size, other bytes: only the hash can tell.
          if (data.byteLength !== tables[1]?.parts[0]?.bytes)
            setManifest(backup, {
              ...backup.manifest,
              tables: [tables[0], { ...tables[1], parts: [{ ...tables[1]?.parts[0], bytes: data.byteLength }] }],
            });
        },
      ],
      [
        'part_missing',
        (backup) => {
          backup.objects.delete(PREFIX + 'tags/00001.ndjson.gz');
        },
      ],
      [
        'rows_mismatch',
        (backup) => {
          const tables = backup.manifest.tables as { rows: number; parts: Part[] }[];
          setManifest(backup, {
            ...backup.manifest,
            tables: [tables[0], { ...tables[1], rows: 2, parts: [{ ...tables[1]?.parts[0], rows: 2 }] }],
          });
        },
      ],
      [
        'size_mismatch',
        (backup) => {
          const tables = backup.manifest.tables as { parts: Part[] }[];
          const first = tables[1]?.parts[0];
          setManifest(backup, {
            ...backup.manifest,
            tables: [tables[0], { ...tables[1], parts: [{ ...first, bytes: (first?.bytes ?? 0) - 1 }] }],
          });
        },
      ],
      [
        'size_mismatch',
        (backup) => {
          // The digest matches, but the manifest expects one byte more than the source returned.
          const tables = backup.manifest.tables as { parts: Part[] }[];
          const first = tables[1]?.parts[0];
          if (!first) throw new Error('missing fixture part');
          first.bytes++;
          setManifest(backup, backup.manifest);
        },
      ],
      [
        'gzip_invalid',
        (backup) => {
          const key = PREFIX + 'tags/00001.ndjson.gz';
          const data = bytes('plain text, not gzip');
          backup.objects.set(key, data);
          const tables = backup.manifest.tables as { parts: Part[] }[];
          setManifest(backup, {
            ...backup.manifest,
            tables: [
              tables[0],
              { ...tables[1], parts: [{ ...tables[1]?.parts[0], bytes: data.byteLength, sha256: sha256(data) }] },
            ],
          });
        },
      ],
      [
        'integrity_failed',
        (_backup, scratch) => {
          scratch.check = 'failed';
        },
      ],
    ];
    for (const [reason, change] of cases) {
      const backup = fixture();
      const drill = deps(backup);
      change(backup, drill.scratch);
      await run(drill.value);
      expect([reason, result(drill.state())?.reason]).toEqual([reason, reason]);
      expect(result(drill.state())?.ok).toBe(false);
      expect(drill.scratch.tables.size).toBe(0);
    }
    // The manifest changed between two steps.
    const backup = fixture();
    const drill = deps(backup);
    await drillStep(drill.value, NOW);
    setManifest(backup, { ...backup.manifest, note: 'changed' });
    await run(drill.value, NOW + CONTINUE_MS);
    expect(result(drill.state())?.reason).toBe('manifest_changed');
  });

  it('rejects a scratch whose stored count differs from the input rows', async () => {
    const drill = deps(fixture());
    const load = drill.scratch.drillLoad.bind(drill.scratch);
    vi.spyOn(drill.scratch, 'drillLoad').mockImplementation((table, width, rows) =>
      rows.length === 0 ? Promise.resolve(0) : load(table, width, rows),
    );
    await run(drill.value);
    expect(result(drill.state())).toMatchObject({ ok: false, reason: 'count_mismatch' });
  });

  it('keeps the verified timestamp when finding the next backup fails at the provider', async () => {
    const drill = deps(fixture());
    const passed = await run(drill.value);
    vi.spyOn(drill.from, 'newest').mockRejectedValueOnce(new Error('unavailable'));
    await run(drill.value, passed + DRILL_INTERVAL_MS);
    expect(result(drill.state())).toMatchObject({
      ok: false,
      reason: 'provider_error',
      ok_at: passed,
      ok_backup: PREFIX,
    });
  });

  it('fails without a backup, and tries a failed app again a day later', async () => {
    const empty: Fixture = { objects: new Map(), manifest: {} };
    const drill = deps(empty);
    await run(drill.value);
    expect(result(drill.state())).toMatchObject({ ok: false, reason: 'no_backup', ok_at: null, backup: null });
    expect(drillDue(drill.state(), ['demo'], NOW)).toBe(NOW + DRILL_RETRY_MS);
  });

  it('tries a failed app again at once under a newer deployment, then a day later under the same one', async () => {
    const empty: Fixture = { objects: new Map(), manifest: {} };
    const drill = deps(empty);
    const old = { ...drill.value, build: 'old' };
    await run(old);
    expect(result(drill.state())).toMatchObject({ ok: false, reason: 'no_backup', build: 'old' });
    // The same deployment waits its day; a newer one (a fix's release) tries at once; an unknown one waits.
    expect(drillDue(drill.state(), ['demo'], NOW + 1, 'old')).toBe(NOW + DRILL_RETRY_MS);
    expect(drillDue(drill.state(), ['demo'], NOW + 1, 'new')).toBe(NOW + 1);
    expect(drillDue(drill.state(), ['demo'], NOW + 1)).toBe(NOW + DRILL_RETRY_MS);
    // A result kept before deployments were recorded counts as another deployment's.
    const { build: _build, ...kept } = result(drill.state()) as DrillResult;
    const before: DrillState = { since: NOW, job: null, apps: { demo: kept } };
    expect(drillDue(before, ['demo'], NOW + 1, 'new')).toBe(NOW + 1);
    // The newer deployment's drill passes once the backup is there, and a pass waits its month whatever the deployment.
    const fixed = deps(fixture());
    fixed.map.set(DRILL_KEY, drill.state());
    await run({ ...fixed.value, build: 'new' }, NOW + 1);
    expect(result(fixed.state())).toMatchObject({ ok: true, build: 'new' });
    expect(drillDue(fixed.state(), ['demo'], NOW + 2, 'newer')).toBeGreaterThan(NOW + DRILL_RETRY_MS);
  });

  it('retries a provider failure from the same part, and gives up after three in a row as inconclusive', async () => {
    const twice = deps(fixture(), { failOpen: 2 });
    await drillStep(twice.value, NOW);
    await drillStep(twice.value, NOW + CONTINUE_MS);
    expect(twice.state()?.job).toMatchObject({ next: 0, errors: 1, due: NOW + CONTINUE_MS + ERROR_RETRY_MS });
    await run(twice.value, NOW + CONTINUE_MS + ERROR_RETRY_MS);
    expect(result(twice.state())).toMatchObject({ ok: true });

    const thrice = deps(fixture(), { failOpen: 3 });
    await run(thrice.value);
    expect(result(thrice.state())).toMatchObject({ ok: false, reason: 'provider_error' });
    const ops = drillOps(thrice.state(), ['demo'], NOW + DAY);
    expect(ops.signals).toEqual([]);
    expect(ops.counters).toEqual({});
  });

  it('drops the rows of a part the provider broke mid-read, and loads it again', async () => {
    const drill = deps(fixture(), { breakKey: PREFIX + 'notes/00002.ndjson.gz' });
    const trim = vi.spyOn(drill.scratch, 'drillTrim');
    await drillStep(drill.value, NOW);
    await drillStep(drill.value, NOW + CONTINUE_MS);
    // Discard a partial write before sleeping, preserving the two confirmed rows of the first part.
    expect(trim).toHaveBeenCalledWith(0, 2);
    await run(drill.value, drill.state()?.job?.due ?? NOW);
    expect(result(drill.state())).toMatchObject({ ok: true, rows: 4 });
  });

  it('loads the parts of a step that was cut off with the object once, not twice', async () => {
    const drill = deps(fixture());
    await drillStep(drill.value, NOW);
    // The object is reset while the second part is awaited: the step never ends, so `next` stays stored as 0.
    let reached = (): void => undefined;
    const second = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const cutOff: DrillSource = {
      newest: () => drill.from.newest(),
      open: (key) => {
        if (!key.endsWith('notes/00002.ndjson.gz')) return drill.from.open(key);
        reached();
        return new Promise(() => undefined);
      },
    };
    void drillStep({ ...drill.value, source: () => cutOff }, NOW + CONTINUE_MS);
    await second;
    expect(drill.state()?.job?.next).toBe(0);
    expect(drill.scratch.tables.get(0)).toHaveLength(2);
    await run(drill.value, NOW + 2 * CONTINUE_MS);
    expect(result(drill.state())).toMatchObject({ ok: true, reason: null, rows: 4 });
  });

  it('checks every file of a native snapshot, loading nothing, and finds a changed or missing one', async () => {
    const drill = deps(snapshotFixture());
    await run(drill.value);
    expect(result(drill.state())).toMatchObject({ ok: true, backup: SNAPSHOT, tables: 0, rows: 0, parts: 4 });
    expect(drill.from.opened).toContain(objectPath('mail-2'));
    expect(drill.scratch.tables.size).toBe(0);

    // Same size, other bytes: only the hash can tell.
    const changed = snapshotFixture();
    const flipped = (changed.objects.get(objectPath('mail-1')) ?? new Uint8Array(1)).slice();
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    changed.objects.set(objectPath('mail-1'), flipped);
    const wrong = deps(changed);
    await run(wrong.value);
    expect(result(wrong.state())).toMatchObject({ ok: false, reason: 'sha256_mismatch' });

    const missing = snapshotFixture();
    missing.objects.delete(objectPath('mail-2'));
    const gone = deps(missing);
    await run(gone.value);
    expect(result(gone.state())).toMatchObject({ ok: false, reason: 'part_missing' });

    const broken = deps(snapshotFixture(), { breakKey: SNAPSHOT + 'database/messages/0.json' });
    const trim = vi.spyOn(broken.scratch, 'drillTrim');
    await run(broken.value);
    expect(result(broken.state())).toMatchObject({ ok: true, parts: 4 });
    expect(trim).not.toHaveBeenCalled();
  });

  it('checks the files a backup shares with others, and finds a changed or missing one', async () => {
    const good = evidenceFixture();
    const passing = deps(good);
    await run(passing.value);
    expect(result(passing.state())).toMatchObject({ ok: true, tables: 2, rows: 4, parts: 5 });
    expect(passing.from.opened).toContain('evidence/2026/12-08.gz');
    const changed = evidenceFixture();
    const key = 'evidence/2026/12-08.gz';
    changed.objects.set(
      key,
      (changed.objects.get(key) ?? new Uint8Array()).map((byte) => byte ^ 1),
    );
    const wrong = deps(changed);
    await run(wrong.value);
    expect(result(wrong.state())).toMatchObject({ ok: false, reason: 'sha256_mismatch' });
    const lost = evidenceFixture();
    lost.objects.delete(key);
    const missing = deps(lost);
    await run(missing.value);
    expect(result(missing.state())).toMatchObject({ ok: false, reason: 'part_missing' });
  });

  it('drills each due app in turn: never drilled first, then the oldest', async () => {
    const drill = deps(fixture(), { apps: ['alpha', 'beta'] });
    const end = await run(drill.value);
    expect(result(drill.state(), 'alpha')?.ok).toBe(true);
    expect(result(drill.state(), 'beta')).toBeUndefined();
    expect(drillDue(drill.state(), ['alpha', 'beta'], end)).toBe(end);
    await run(drill.value, end);
    expect(result(drill.state(), 'beta')?.ok).toBe(true);
    expect(drill.map.has(DRILL_KEY)).toBe(true);
  });

  it('keeps the native snapshot prefix through a failed drill and moves it only on success', async () => {
    const source = snapshotFixture();
    const drill = deps(source, { apps: ['mail-hero'] });
    const passed = await run(drill.value);
    expect(provenBackup(drill.state(), 'mail-hero')).toBe(SNAPSHOT);
    const newer = SNAPSHOT.replace('12-09', '12-10');
    source.backup = newer;
    source.objects.set(newer + 'manifest.json', bytes('{broken'));
    const failed = await run(drill.value, passed + DRILL_INTERVAL_MS);
    expect(result(drill.state(), 'mail-hero')).toMatchObject({ ok: false, backup: newer, ok_backup: SNAPSHOT });
    for (const [key, data] of source.objects)
      if (key.startsWith(SNAPSHOT)) source.objects.set(key.replace(SNAPSHOT, newer), data);
    await run(drill.value, failed + DRILL_INTERVAL_MS);
    expect(provenBackup(drill.state(), 'mail-hero')).toBe(newer);
  });

  it('keeps ok_backup through a later failed drill so provenBackup stays pinned', async () => {
    const first = fixture();
    const drill = deps(first, { apps: ['vps'] });
    const end = await run(drill.value);
    expect(provenBackup(drill.state(), 'vps')).toBe(PREFIX);
    expect(result(drill.state(), 'vps')?.ok_backup).toBe(PREFIX);
    // A later drill on a newer broken backup fails, but ok_backup keeps the earlier proven backup.
    const nextPrefix = 'backups/2026-12-10T052300Z/';
    first.backup = nextPrefix;
    first.objects.set(nextPrefix + 'manifest.json', bytes('{broken'));
    await run(drill.value, end + DRILL_INTERVAL_MS);
    expect(result(drill.state(), 'vps')).toMatchObject({
      ok: false,
      reason: 'manifest_invalid',
      backup: nextPrefix,
      ok_backup: PREFIX,
    });
    expect(provenBackup(drill.state(), 'vps')).toBe(PREFIX);
  });
});

describe('which apps, and when', () => {
  it('drills every second copy but the private one, including Storage itself', () => {
    const callers = new Map([
      ['tasks', 'tasks-copies'],
      ['private-backup', 'private-backup-copies'],
      ['home', 'home-copies'],
      ['mail-hero', 'mail-hero-copies'],
      ['storage', 'storage-copies'],
    ]);
    expect(drilledApps(callers)).toEqual(['home', 'mail-hero', 'storage', 'tasks']);
    expect(drilledApps(callers, ['vps'])).toEqual(['home', 'mail-hero', 'storage', 'tasks', 'vps']);
    expect(drillDue(null, [], NOW)).toBe(Infinity);
    expect(drillDue(null, ['tasks'], NOW)).toBe(NOW);
  });
});

describe('the Ops part', () => {
  const passed = (at: number): DrillResult => ({
    at,
    ok: true,
    reason: null,
    ok_at: at,
    backup: PREFIX,
    tables: 1,
    rows: 1,
    parts: 1,
    bytes: 10,
    duration_ms: 5,
  });

  it("counts each app's age, and warns of a failed drill and of an app without a pass for 35 days", () => {
    expect(drillOps(null, ['tasks'], NOW)).toEqual({ counters: {}, signals: [] });
    const state: DrillState = {
      since: NOW - 40 * DAY,
      job: null,
      apps: {
        tasks: passed(NOW - 2 * DAY),
        'mail-hero': passed(NOW - 10 * DAY),
        'personal-mcp': { ...passed(NOW - DAY), ok: false, reason: 'sha256_mismatch', ok_at: NOW - 10 * DAY },
        links: { ...passed(NOW - DAY), ok: false, reason: 'no_backup', ok_at: null },
      },
    };
    const ops = drillOps(state, ['links', 'mail-hero', 'personal-mcp', 'tasks', 'watch'], NOW);
    expect(ops.counters).toEqual({
      drill_mail_hero_age_hours: 240,
      drill_tasks_age_hours: 48,
    });
    // links waits for its first backup since yesterday; watch had no drill at all.
    expect(ops.signals.map((signal) => [signal.code, signal.metrics])).toEqual([
      ['restore_drill_failed', { apps: 1, app_personal_mcp: 1, reason_sha256_mismatch: 1 }],
      ['restore_drill_stale', { apps: 1, app_watch: 1 }],
    ]);
    // A new state does not count as stale until 35 days passed.
    expect(drillOps({ since: NOW - DAY, job: null, apps: {} }, ['tasks'], NOW).signals).toEqual([]);
    expect(
      drillOps({ since: NOW - DRILL_STALE_MS - 1, job: null, apps: {} }, ['tasks'], NOW).signals.map(
        (signal) => signal.code,
      ),
    ).toEqual(['restore_drill_stale']);
  });

  it('waits three days for a new app’s first backup, then says it is late, and still fails one whose backups vanished', async () => {
    const drill = deps({ objects: new Map(), manifest: {} });
    const warnings = (now: number) =>
      drillOps(drill.state(), ['demo'], now).signals.map((signal) => [signal.code, signal.metrics]);
    await run(drill.value);
    expect(drillOps(drill.state(), ['demo'], NOW)).toEqual({
      counters: {},
      signals: [],
    });
    // Each day's look keeps the day of the first.
    for (const day of [1, 2, 3]) await run(drill.value, NOW + day * DRILL_RETRY_MS);
    expect(result(drill.state())).toMatchObject({ first_at: NOW, at: NOW + 3 * DAY, reason: 'no_backup' });
    expect(warnings(NOW + FIRST_BACKUP_MS)).toEqual([]);
    expect(warnings(NOW + FIRST_BACKUP_MS + 1)).toEqual([
      ['restore_drill_stale', { apps: 1, app_demo: 1, reason_no_backup: 1 }],
    ]);
    // The first backup arrives and passes; the app then lost every backup it had.
    const arrived = deps(fixture());
    arrived.map.set(DRILL_KEY, drill.state());
    await run(arrived.value, NOW + 4 * DAY);
    expect(drillOps(arrived.state(), ['demo'], NOW + 4 * DAY).signals).toEqual([]);
    const lost = deps({ objects: new Map(), manifest: {} });
    lost.map.set(DRILL_KEY, arrived.state());
    await run(lost.value, NOW + 35 * DAY);
    expect(drillOps(lost.state(), ['demo'], NOW + 35 * DAY).signals.map((signal) => signal.metrics)).toEqual([
      { apps: 1, app_demo: 1, reason_no_backup: 1 },
    ]);
  });

  it('keeps a finding over a drill that could not run, until one passes', async () => {
    const found: DrillResult = { ...passed(NOW - DAY), ok: false, reason: 'part_missing', backup: 'backups/old/' };
    const state: DrillState = { since: NOW - DAY, job: null, apps: { demo: found } };
    const unread = deps(fixture(), { failOpen: 3 });
    unread.map.set(DRILL_KEY, state);
    await run(unread.value);
    expect(result(unread.state())).toMatchObject({ ok: false, reason: 'part_missing', backup: 'backups/old/' });
    expect(drillOps(unread.state(), ['demo'], NOW).signals.map(({ code }) => code)).toEqual(['restore_drill_failed']);
    const fixed = deps(fixture());
    fixed.map.set(DRILL_KEY, unread.state());
    await run(fixed.value, NOW + 2 * DAY);
    expect(result(fixed.state())).toMatchObject({ ok: true, reason: null, backup: PREFIX });
    expect(drillOps(fixed.state(), ['demo'], NOW + 2 * DAY).signals).toEqual([]);
  });

  it("counts a later app's 35 days from its own first drill, not from Storage's", () => {
    const broken = { ...passed(NOW), ok: false, reason: 'provider_error' as const, ok_at: null };
    const at = (first: number): string[] =>
      drillOps(
        { since: NOW - 90 * DAY, job: null, apps: { tasks: { ...broken, first_at: first } } },
        ['tasks'],
        NOW,
      ).signals.map((signal) => signal.code);
    expect(at(NOW - DRILL_STALE_MS)).toEqual([]);
    expect(at(NOW - DRILL_STALE_MS - 1)).toEqual(['restore_drill_stale']);
  });

  it("names the failed apps and reasons on the warning within ops-v1's 12 metrics, and counts them all", () => {
    const apps = Array.from({ length: 14 }, (_, index) => `app-${String(index).padStart(2, '0')}`);
    const state: DrillState = {
      since: NOW - DAY,
      job: null,
      apps: Object.fromEntries(
        apps.map((app) => [app, { ...passed(NOW - DAY), ok: false, reason: 'part_missing' as const, ok_at: null }]),
      ),
    };
    const [failed] = drillOps(state, apps, NOW).signals;
    expect(failed?.code).toBe('restore_drill_failed');
    expect(Object.keys(failed?.metrics ?? {})).toHaveLength(12);
    expect(failed?.metrics).toMatchObject({ apps: 14, app_app_00: 1, app_app_10: 1 });
    expect(failed?.metrics).not.toHaveProperty('app_app_11');
    // Two apps, one reason: the reason counts both.
    const two = drillOps(
      { ...state, apps: { a: state.apps['app-00'] as DrillResult, b: state.apps['app-01'] as DrillResult } },
      ['a', 'b'],
      NOW,
    );
    expect(two.signals[0]?.metrics).toEqual({ apps: 2, app_a: 1, app_b: 1, reason_part_missing: 2 });
  });

  it("folds Storage's two drills, of its backup and of that one's copy, into the one further behind", () => {
    const state = (storage: DrillResult): DrillState => ({ since: NOW - 40 * DAY, job: null, apps: { storage } });
    const own = (days: number, code = ''): OwnDrill => ({
      since: NOW - 40 * DAY,
      last: { code },
      last_passed_at: NOW - days * DAY,
    });
    const facts = (copy: DrillResult, restored: OwnDrill) => {
      const { counters, signals } = drillOps(state(copy), ['storage'], NOW, restored);
      return [counters.drill_storage_age_hours, signals.map(({ code }) => code)];
    };
    expect(facts(passed(NOW - 2 * DAY), own(3))).toEqual([72, []]);
    expect(facts(passed(NOW - 5 * DAY), own(3))).toEqual([120, []]);
    expect(facts(passed(NOW - 5 * DAY), own(3, 'part_missing'))).toEqual([120, ['restore_drill_failed']]);
    const broken = { ...passed(NOW - DAY), ok: false, reason: 'part_missing' as const, ok_at: NOW - 3 * DAY };
    expect(facts(broken, own(5))).toEqual([120, ['restore_drill_failed']]);
    // No copy yet: no age, and nothing to warn of for the days a new app's first backup may take.
    const waiting = { ...passed(NOW), ok: false, reason: 'no_backup' as const, ok_at: null, first_at: NOW - DAY };
    expect(facts(waiting, own(30))).toEqual([undefined, []]);
    expect(facts({ ...waiting, first_at: NOW - 4 * DAY }, own(30))).toEqual([undefined, ['restore_drill_stale']]);
  });

  it("counts Storage's own drill as the app storage: its age, a failed one, and none passed for 35 days", () => {
    const own = (fields: Partial<OwnDrill>): OwnDrill => ({
      since: NOW - 40 * DAY,
      last: null,
      last_passed_at: null,
      ...fields,
    });
    // Before its first drill nothing, as for the copies.
    expect(drillOps(null, ['tasks'], NOW, null)).toEqual({ counters: {}, signals: [] });
    const fine = drillOps(null, [], NOW, own({ last: { code: '' }, last_passed_at: NOW - 3 * DAY }));
    expect(fine).toEqual({
      counters: { drill_storage_age_hours: 72 },
      signals: [],
    });
    const state: DrillState = { since: NOW - DAY, job: null, apps: { tasks: passed(NOW - DAY) } };
    const failed = drillOps(
      state,
      ['tasks'],
      NOW,
      own({ last: { code: 'part_hash_mismatch' }, last_passed_at: NOW - 10 * DAY }),
    );
    expect(failed.counters).toEqual({
      drill_tasks_age_hours: 24,
      drill_storage_age_hours: 240,
    });
    expect(failed.signals.map((signal) => [signal.code, signal.metrics])).toEqual([
      ['restore_drill_failed', { apps: 1, app_storage: 1, reason_part_hash_mismatch: 1 }],
    ]);
    const never = drillOps(state, ['tasks'], NOW, own({ last: { code: 'backup_not_found' } }));
    expect(never.signals.map((signal) => [signal.code, signal.metrics])).toEqual([
      ['restore_drill_failed', { apps: 1, app_storage: 1, reason_backup_not_found: 1 }],
      ['restore_drill_stale', { apps: 1, app_storage: 1 }],
    ]);
  });
});

describe('the sources', () => {
  it("takes only a backup folder's own prefix", () => {
    expect(backupPrefix('backups/2026-12-09T052300Z/')).toBe(PREFIX);
    expect(backupPrefix('backups/../')).toBeNull();
  });

  it('finds the newest folder of a Dropbox copy that holds its manifest', async () => {
    const files = new Map<string, Uint8Array>([
      ['/namespaces/tasks-copies/backups/2026-12-08T100000Z/manifest.json', bytes('{"old":true}')],
      ['/namespaces/tasks-copies/backups/2026-12-09T100000Z/t/00001.ndjson.gz', bytes('incomplete')],
    ]);
    const calls: string[] = [];
    const dropbox = {
      json(method: string, args: Record<string, unknown>) {
        calls.push(method);
        if (method === 'files/list_folder') {
          expect(args).toMatchObject({ path: '/namespaces/tasks-copies/backups', recursive: false });
          return Promise.resolve({
            entries: [
              { '.tag': 'folder', name: '2026-12-08T100000Z' },
              { '.tag': 'file', name: 'latest.json' },
            ],
            has_more: true,
            cursor: 'c1',
          });
        }
        return Promise.resolve({
          entries: [
            { '.tag': 'folder', name: '2026-12-09T100000Z' },
            { '.tag': 'folder', name: 'junk' },
          ],
          has_more: false,
        });
      },
      download(path: string) {
        const data = files.get(path);
        if (data === undefined) return Promise.reject(failure(Code.NOT_FOUND, 'NOT_FOUND'));
        return Promise.resolve({ response: new Response(data), metadata: {} });
      },
    } as unknown as Pick<Dropbox, 'json' | 'download'>;
    const copy = dropboxSource(dropbox, 'tasks-copies');
    const newest = await copy.newest();
    expect(newest?.backup).toBe('backups/2026-12-08T100000Z/');
    expect(calls).toEqual(['files/list_folder', 'files/list_folder/continue']);
    expect(await copy.open('backups/2026-12-09T100000Z/manifest.json')).toBeNull();
    const missing = { json: () => Promise.reject(failure(Code.NOT_FOUND, 'NOT_FOUND')) } as unknown as Pick<
      Dropbox,
      'json' | 'download'
    >;
    expect(await dropboxSource(missing, 'tasks-copies').newest()).toBeNull();
  });

  it('without backup folders, finds the newest complete native snapshot: newest date, then newest manifest', async () => {
    const root = '/namespaces/mail-hero-copies/snapshots-v2';
    const id = (n: number) => `0b6f6c2e-6d1a-4e0b-9a59-3f1c2d4e5a6${String(n)}`;
    const manifest = (at: string) => bytes(JSON.stringify({ format: 'mailhero.native-backup.v2', created_at: at }));
    const files = new Map<string, Uint8Array>([
      [`${root}/2026-12-08/${id(1)}/manifest.json`, manifest('2026-12-08T03:00:00Z')],
      [`${root}/2026-12-09/${id(2)}/manifest.json`, manifest('2026-12-09T03:00:00Z')],
      [`${root}/2026-12-09/${id(3)}/manifest.json`, manifest('2026-12-09T09:00:00Z')],
    ]);
    const folders = new Map<string, string[]>([
      [root, ['2026-12-08', '2026-12-09', '2026-12-10', 'junk']],
      [`${root}/2026-12-08`, [id(1)]],
      [`${root}/2026-12-09`, [id(3), id(2), 'not-an-id']],
      // The newest date holds only a snapshot still being copied (no manifest yet).
      [`${root}/2026-12-10`, [id(4)]],
    ]);
    const listed: string[] = [];
    const dropbox = {
      json(_method: string, args: Record<string, unknown>) {
        const path = String(args.path);
        listed.push(path);
        const names = folders.get(path);
        if (names === undefined) return Promise.reject(failure(Code.NOT_FOUND, 'NOT_FOUND'));
        return Promise.resolve({ entries: names.map((name) => ({ '.tag': 'folder', name })), has_more: false });
      },
      download(path: string) {
        const data = files.get(path);
        if (data === undefined) return Promise.reject(failure(Code.NOT_FOUND, 'NOT_FOUND'));
        return Promise.resolve({ response: new Response(data), metadata: {} });
      },
    } as unknown as Pick<Dropbox, 'json' | 'download'>;
    const newest = await dropboxSource(dropbox, 'mail-hero-copies').newest();
    expect(newest?.backup).toBe(`snapshots-v2/2026-12-09/${id(3)}/`);
    expect(listed).toEqual(['/namespaces/mail-hero-copies/backups', root, `${root}/2026-12-10`, `${root}/2026-12-09`]);
  });
});

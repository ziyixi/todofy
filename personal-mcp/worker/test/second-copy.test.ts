/**
 * Personal MCP's second copy (src/second-copy.ts) in Node: a manifest's objects (its tables' parts, then the KV keys'),
 * a whole copy over the store's KV, a bucket in memory and an in-memory BackupObjects, held while a backup job runs,
 * nothing without the binding, and what Ops reports. test/runtime/second-copy.test.ts copies a real backup in workerd.
 * Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { COPY_KEY, OBJECTS_PER_STEP, PULL_KEY, type CopyState, type PullState } from '@ziyixi/backup-copy';
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { expect, it, vi } from 'vitest';
import {
  BACKUP_FORMAT,
  BACKUP_KEY,
  BACKUP_ROOT,
  BACKUP_STALE_MS,
  MANIFEST,
  SECOND_COPY_KEY,
  SECOND_COPY_PULL_KEY,
  STATE_KEYS,
  type BackupStorage,
} from '../src/backup.ts';
import { buildOpsStatus } from '../src/ops.ts';
import { copyObjects, runSecondCopy, secondCopyDue, secondCopyFacts, secondCopyOps } from '../src/second-copy.ts';

// ops.ts's entrypoint class, which these tests never construct.
vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    env: unknown;
    constructor(_ctx?: unknown, env?: unknown) {
      this.env = env;
    }
  },
}));

const NOW = Date.parse('2026-11-28T12:00:00Z');
const PREFIX = 'backups/2026-11-28T052300Z/';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** A manifest of `tables` tables of one part each and one KV part, with the parts' bytes. */
function backup(tables: number) {
  const objects = new Map<string, Uint8Array>();
  const part = (key: string, seed: number) => {
    const data = new TextEncoder().encode(`synthetic part ${String(seed)}\n`);
    objects.set(key, data);
    return { key, rows: 1, bytes: data.byteLength, sha256: sha(data) };
  };
  const parts = Array.from({ length: tables }, (_, index) =>
    part(`${PREFIX}tables/t${String(index).padStart(2, '0')}/00001.ndjson.gz`, index),
  );
  const kv = part(`${PREFIX}kv/00001.ndjson.gz`, 99);
  const document = {
    format: BACKUP_FORMAT,
    schema_version: 2,
    trigger: 'scheduled',
    tables: parts.map((entry, index) => ({ name: `t${String(index)}`, rows: 1, bytes: entry.bytes, parts: [entry] })),
    kv: { rows: 1, bytes: kv.bytes, parts: [kv] },
  };
  objects.set(`${PREFIX}${MANIFEST}`, new TextEncoder().encode(JSON.stringify(document)));
  return { objects, keys: [...parts.map((entry) => entry.key), kv.key, `${PREFIX}${MANIFEST}`], document };
}

/** The store's KV over a Map, copying values as storage does. */
function kvStorage(): BackupStorage {
  const values = new Map<string, unknown>();
  return {
    kv: {
      get: (key: string) => structuredClone(values.get(key)),
      put: (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
    },
    transactionSync: <T>(closure: () => T) => closure(),
  } as unknown as BackupStorage;
}
/** A bucket of `objects`, as R2's get answers. */
function bucketOf(objects: ReadonlyMap<string, Uint8Array>): R2Bucket {
  return {
    get: (key: string) => {
      const data = objects.get(key);
      return Promise.resolve(
        data === undefined
          ? null
          : {
              size: data.byteLength,
              etag: 'e',
              body: new Blob([data.slice()]).stream(),
              arrayBuffer: () => Promise.resolve(data.slice().buffer),
              text: () => Promise.resolve(new TextDecoder().decode(data)),
            },
      );
    },
    head: (key: string) => {
      const data = objects.get(key);
      return Promise.resolve(data === undefined ? null : { size: data.byteLength, etag: 'e' });
    },
  } as unknown as R2Bucket;
}

it("lists a manifest's table parts, then its KV part, and names what is wrong with one", () => {
  const { document, keys } = backup(3);
  const listed = copyObjects(JSON.stringify(document), PREFIX);
  if (typeof listed === 'string') throw new Error(listed);
  expect(listed.map((object) => object.key)).toEqual(keys.slice(0, -1));
  expect(copyObjects('[', PREFIX)).toBe('manifest_invalid');
  expect(copyObjects(JSON.stringify({ ...document, format: 'other' }), PREFIX)).toBe('manifest_invalid');
  const many = Array.from({ length: 10_001 }, (_, index) => ({
    key: `${PREFIX}tables/a/${String(index)}`,
    rows: 0,
    bytes: 0,
    sha256: '0'.repeat(64),
  }));
  expect(copyObjects(JSON.stringify({ ...document, tables: [{ rows: 0, bytes: 0, parts: many }] }), PREFIX)).toBe(
    'too_many_objects',
  );
  // Its state is the store's own: no backup holds it and no restore writes it.
  expect(SECOND_COPY_KEY).toBe(COPY_KEY);
  expect(STATE_KEYS).toContain(SECOND_COPY_KEY);
  expect(SECOND_COPY_PULL_KEY).toBe(PULL_KEY);
  expect(STATE_KEYS).toContain(SECOND_COPY_PULL_KEY);
});

it('copies the newest backup in bounded steps, waits while a backup job runs, and does nothing without the binding', async () => {
  const { objects, keys } = backup(12);
  const storage = kvStorage();
  const bucket = bucketOf(objects);
  const copies = new FakeBackupObjects();
  // Without the binding: nothing, and no state.
  expect(await runSecondCopy(storage, bucket, undefined, NOW, false)).toBe(Infinity);
  expect(storage.kv.get(SECOND_COPY_KEY)).toBeUndefined();
  expect(secondCopyFacts(storage, bucket, undefined).status).toBe('not_configured');
  // No backup yet: nothing to copy, after the pull-back's check found no copy in the namespace either.
  expect(await runSecondCopy(storage, bucket, copies, NOW, false)).toBe(Infinity);
  expect(copies.calls.map((call) => [call.method, call.key])).toEqual([['list', BACKUP_ROOT]]);
  expect(storage.kv.get<PullState>(SECOND_COPY_PULL_KEY)).toMatchObject({ phase: 'done', outcome: 'none' });
  storage.kv.put(BACKUP_KEY, { last_key: PREFIX, last_backup_at: NOW + 1, job: null });
  // Held by a backup job: no job starts.
  expect(await runSecondCopy(storage, bucket, copies, NOW + 1, true)).toBe(Infinity);
  expect(secondCopyDue(storage, bucket, copies, true)).toBe(Infinity);
  let at = await runSecondCopy(storage, bucket, copies, NOW + 1, false);
  expect(secondCopyFacts(storage, bucket, copies).status).toBe('copying');
  const perStep: number[] = [];
  while (Number.isFinite(at)) {
    const before = copies.calls.length;
    const next = await runSecondCopy(storage, bucket, copies, at, false);
    perStep.push(copies.calls.length - before);
    if (!Number.isFinite(next)) break;
    at = next;
  }
  expect(perStep).toEqual([OBJECTS_PER_STEP, keys.length - OBJECTS_PER_STEP]);
  expect(copies.calls.map((call) => call.key)).toEqual([BACKUP_ROOT, ...keys]);
  expect(storage.kv.get<CopyState>(SECOND_COPY_KEY)?.copied).toMatchObject({
    prefix: PREFIX,
    backup_at: NOW + 1,
    copied_at: at,
  });
  expect(secondCopyFacts(storage, bucket, copies)).toEqual({
    status: 'ok',
    copied_at: at,
    backup_at: NOW + 1,
    code: null,
    since: NOW,
  });
});

it('reports the copy to Ops: two counters, and warnings with the severity of a warning', () => {
  expect(secondCopyOps(null, NOW)).toEqual({ counters: {}, signals: [] });
  const ok = { status: 'ok' as const, copied_at: NOW - 1000, backup_at: NOW - 2000, code: null, since: NOW - 5000 };
  expect(secondCopyOps(ok, NOW)).toEqual({
    counters: { second_copy_at_ms: NOW - 1000, second_copy_backup_at_ms: NOW - 2000 },
    signals: [],
  });
  expect(secondCopyOps(ok, NOW - 2000 + BACKUP_STALE_MS + 1000).signals).toEqual([
    {
      code: 'second_copy_stale',
      severity: Severity.WARNING,
      metrics: { age_seconds: BACKUP_STALE_MS / 1000 + 1, has_copy: 1 },
    },
  ]);
  const failed = { ...ok, status: 'failed' as const, code: 'quota_exceeded' };
  const status = buildOpsStatus(
    {
      stage: 'work_memory',
      build_sha: 'synthetic',
      subscriptions: 0,
      deliveries: {},
      last_delivery: null,
      sources: [],
      work: { open: 0, waiting: 0, pending_reports: 0 },
      last_tool_at: null,
      last_subscription_at: null,
      last_subscription_request: null,
      backup: null,
      restore: null,
      drill: null,
      verify: null,
      meaning: 'synthetic',
      second_copy: failed,
      guard: null,
    },
    NOW,
  );
  expect(status).toMatchObject({
    health: 'degraded',
    counters: { second_copy_at_ms: NOW - 1000, second_copy_backup_at_ms: NOW - 2000 },
  });
  expect(status.signals).toMatchObject([
    { code: 'second_copy_failed', severity: 'warning', metrics: { quota_exceeded: 1 } },
  ]);
});

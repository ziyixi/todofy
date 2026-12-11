/**
 * Mailsort's second copy (src/second-copy.ts) in Node: a manifest's objects table by table, a whole copy over the
 * object's KV, a bucket in memory and an in-memory BackupObjects (a lost answer found by its metadata, an existing key,
 * a different one refused), held while a backup job runs, nothing without the binding, and the Ops view.
 * test/runtime/second-copy.test.ts copies a real backup in workerd. Synthetic values only.
 */
import { COPY_KEY, OBJECTS_PER_STEP, PULL_KEY, type CopyState, type PullState } from '@ziyixi/backup-copy';
import { FakeBackupObjects, MemoryKv } from '@ziyixi/backup-copy/testing';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { expect, it } from 'vitest';
import { BACKUP_FORMAT, BACKUP_ROOT, MANIFEST, type Kv } from '../src/backup.ts';
import { BACKUP_STALE_MS } from '../src/limits.ts';
import { copyObjects, runSecondCopy, secondCopyDue, secondCopyFacts, secondCopyOps } from '../src/second-copy.ts';

const NOW = Date.parse('2026-11-28T11:42:00Z');
const PREFIX = 'backups/2026-11-28T114100Z/';

/** A backup of `tables` tables of `parts` parts each under PREFIX. */
function backup(tables: number, parts = 1) {
  const objects = new Map<string, Uint8Array>();
  const keys: string[] = [];
  const manifest = {
    format: BACKUP_FORMAT,
    object: 'mailsort-v1',
    started_at: '2026-11-28T11:41:00Z',
    created_at: '2026-11-28T11:41:30Z',
    schema_version: 1,
    trigger: 'scheduled',
    tables: Array.from({ length: tables }, (_, table) => ({
      name: `t${String(table)}`,
      sql: '',
      indexes: [],
      columns: ['rowid'],
      key: ['rowid'],
      rows: parts,
      bytes: 0,
      parts: Array.from({ length: parts }, (_, part) => {
        const key = `${PREFIX}t${String(table)}/${String(part + 1).padStart(5, '0')}.ndjson.gz`;
        const data = new TextEncoder().encode(`synthetic ${key}\n`);
        objects.set(key, data);
        keys.push(key);
        return { key, rows: 1, bytes: data.byteLength, sha256: '0'.repeat(64) };
      }),
    })),
  };
  objects.set(PREFIX + MANIFEST, new TextEncoder().encode(JSON.stringify(manifest)));
  keys.push(PREFIX + MANIFEST);
  const bucket = {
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
  return { manifest, keys, bucket };
}

/** Steps the copy from `at` while a step is due; answers the calls each step made. */
async function drive(
  env: Parameters<typeof runSecondCopy>[0],
  kv: Kv,
  copies: FakeBackupObjects,
  at: number,
): Promise<number[]> {
  const perStep: number[] = [];
  for (let due = await runSecondCopy(env, kv, at, false); Number.isFinite(due);) {
    const before = copies.calls.length;
    due = await runSecondCopy(env, kv, due, false);
    perStep.push(copies.calls.length - before);
  }
  return perStep;
}

it("lists a manifest's parts table by table, and names what is wrong with one", () => {
  const { manifest, keys } = backup(3, 2);
  const listed = copyObjects(JSON.stringify(manifest), PREFIX);
  if (typeof listed === 'string') throw new Error(listed);
  expect(listed.map((object) => object.key)).toEqual(keys.slice(0, -1));
  expect(copyObjects('{', PREFIX)).toBe('manifest_invalid');
  expect(copyObjects(JSON.stringify({ ...manifest, format: 'watch-backup-v1' }), PREFIX)).toBe('manifest_invalid');
  expect(copyObjects(JSON.stringify(manifest), 'backups/2026-11-29T114100Z/')).toBe('manifest_invalid');
});

it('copies the newest backup a bounded number a step, waits while a backup job runs, and does nothing unbound', async () => {
  const { keys, bucket } = backup(12);
  const kv = new MemoryKv() as unknown as Kv;
  const copies = new FakeBackupObjects();
  expect(await runSecondCopy({ BACKUPS: bucket }, kv, NOW, false)).toBe(Infinity);
  expect(secondCopyFacts({ BACKUPS: bucket }, kv).status).toBe('not_configured');
  expect(kv.get(COPY_KEY)).toBeUndefined();
  kv.put('backup', { last_key: PREFIX, last_backup_at: NOW, job: null });
  const env = { BACKUPS: bucket, BACKUP_COPIES: copies };
  expect(await runSecondCopy(env, kv, NOW, true)).toBe(Infinity);
  expect(secondCopyDue(env, kv, true)).toBe(Infinity);
  // The pull-back's check lists the namespace once, before the copy starts its job (a step that calls nothing).
  expect(await drive(env, kv, copies, NOW)).toEqual([0, OBJECTS_PER_STEP, keys.length - OBJECTS_PER_STEP]);
  expect(copies.calls.map((call) => call.key)).toEqual([BACKUP_ROOT, ...keys]);
  expect(kv.get<PullState>(PULL_KEY)).toMatchObject({ phase: 'done', outcome: 'none' });
  expect(secondCopyFacts(env, kv)).toMatchObject({ status: 'ok', backup_at: NOW, code: null, since: NOW });
});

it('finds a lost answer by its metadata, takes an existing key as copied, and refuses a different one', async () => {
  const { keys, bucket } = backup(3);
  const kv = new MemoryKv() as unknown as Kv;
  const copies = new FakeBackupObjects();
  kv.put('backup', { last_key: PREFIX, last_backup_at: NOW, job: null });
  const [first = '', second = '', , manifest = ''] = keys;
  await copies.preload(second, Uint8Array.from(new TextEncoder().encode(`synthetic ${second}\n`)));
  await copies.preload(manifest, Uint8Array.from(new TextEncoder().encode('{"synthetic": "other"}')));
  copies.fault = { create: 1, land: true };
  await drive({ BACKUPS: bucket, BACKUP_COPIES: copies }, kv, copies, NOW);
  expect(copies.calls.filter((call) => call.key === first).map((call) => call.method)).toEqual(['create', 'stat']);
  expect(copies.calls.filter((call) => call.key === second).map((call) => call.method)).toEqual(['create', 'stat']);
  expect(kv.get<CopyState>(COPY_KEY)).toMatchObject({
    job: null,
    copied: null,
    failed: { prefix: PREFIX, code: 'copy_conflict' },
  });
});

it('reports the copy to Ops: two counters, and warnings with the severity of a warning; nothing unbound', () => {
  expect(secondCopyOps(null, NOW)).toEqual({ counters: {}, signals: [] });
  expect(
    secondCopyOps({ status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null }, NOW),
  ).toEqual({ counters: {}, signals: [] });
  const ok = { status: 'ok' as const, copied_at: NOW, backup_at: NOW - 1000, code: null, since: NOW - 5000 };
  expect(secondCopyOps(ok, NOW)).toEqual({
    counters: { second_copy_at_ms: NOW, second_copy_backup_at_ms: NOW - 1000 },
    signals: [],
  });
  expect(secondCopyOps({ ...ok, status: 'failed', code: 'storage_error' }, NOW + BACKUP_STALE_MS).signals).toEqual([
    { code: 'second_copy_failed', severity: Severity.WARNING, metrics: { storage_error: 1 } },
    {
      code: 'second_copy_stale',
      severity: Severity.WARNING,
      metrics: { age_seconds: BACKUP_STALE_MS / 1000 + 1, has_copy: 1 },
    },
  ]);
});

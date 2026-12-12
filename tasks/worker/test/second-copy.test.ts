/**
 * Tasks' second copy (src/second-copy.ts) in Node: a manifest's objects table by table, a whole copy of a daily and of
 * a manual backup over the jobs object's KV, a bucket in memory and an in-memory BackupObjects (parts then the manifest,
 * a bounded number a step, a lost answer found by its metadata, an existing key, a different one refused), held while
 * a backup job runs, and nothing without the binding. test/runtime/second-copy.test.ts runs it from the real Alarm in
 * workerd. Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { COPY_KEY, OBJECTS_PER_STEP, PULL_KEY, RETRY_MS, type CopyState, type PullState } from '@ziyixi/backup-copy';
import { FakeBackupObjects, MemoryKv } from '@ziyixi/backup-copy/testing';
import { expect, test } from 'vitest';
import { BACKUP_FORMAT, BACKUP_ROOT, MANIFEST, STATE_KEY } from '../src/backup-runner.ts';
import { copyObjects, runSecondCopy, secondCopyDue, secondCopyFacts } from '../src/second-copy.ts';

const NOW = Date.parse('2026-11-28T10:05:00Z');
const DAILY = 'backups/2026-11-28T100000Z/';
const MANUAL = 'manual/2026-11-28T140000Z/';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** A backup under `prefix` of `tables` tables of `parts` parts each, its objects and its manifest. */
function backup(prefix: string, tables: number, parts = 1) {
  const objects = new Map<string, Uint8Array>();
  const keys: string[] = [];
  const document = {
    format: BACKUP_FORMAT,
    started_at: '2026-11-28T10:00:00Z',
    created_at: '2026-11-28T10:01:00Z',
    tasks: {
      schema_version: '0001_synthetic.sql',
      change_sequence: { start: 1, end: 1 },
      tables: Array.from({ length: tables }, (_, table) => {
        const entries = Array.from({ length: parts }, (_, part) => {
          const key = `${prefix}t${String(table).padStart(2, '0')}/${String(part + 1).padStart(5, '0')}.ndjson.gz`;
          const data = new TextEncoder().encode(`synthetic ${key}\n`);
          objects.set(key, data);
          keys.push(key);
          return { key, rows: 1, bytes: data.byteLength, sha256: sha(data) };
        });
        return {
          name: `t${String(table)}`,
          columns: ['id'],
          key: ['id'],
          max_rowid: parts,
          rows: parts,
          bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
          parts: entries,
        };
      }),
    },
  };
  objects.set(`${prefix}${MANIFEST}`, new TextEncoder().encode(JSON.stringify(document)));
  keys.push(`${prefix}${MANIFEST}`);
  return { objects, keys, document };
}

function bucketOf(...backups: { objects: Map<string, Uint8Array> }[]): R2Bucket {
  const objects = new Map(backups.flatMap((item) => [...item.objects]));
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

/** Steps the copy from `at` while it has a step due; answers the objects each step called for. */
async function drive(env: Parameters<typeof runSecondCopy>[0], kv: MemoryKv, copies: FakeBackupObjects, at: number) {
  const perStep: number[] = [];
  for (let due = await runSecondCopy(env, kv, at, false); Number.isFinite(due);) {
    const before = copies.calls.length;
    at = due;
    due = await runSecondCopy(env, kv, at, false);
    perStep.push(copies.calls.length - before);
  }
  return { perStep, at };
}

test("lists a manifest's parts table by table, and names what is wrong with one", () => {
  const { document, keys } = backup(DAILY, 3, 2);
  const listed = copyObjects(JSON.stringify(document), DAILY);
  if (typeof listed === 'string') throw new Error(listed);
  expect(listed.map((object) => object.key)).toEqual(keys.slice(0, -1));
  expect(copyObjects('{', DAILY)).toBe('manifest_invalid');
  expect(copyObjects(JSON.stringify({ ...document, format: 'other' }), DAILY)).toBe('manifest_invalid');
  // A part named outside the backup's prefix is no part of it.
  expect(copyObjects(JSON.stringify(document), MANUAL)).toBe('manifest_invalid');
});

test('copies the newest backup, daily or manual, a bounded number a step and the manifest last; held and unbound do nothing', async () => {
  const daily = backup(DAILY, 12);
  const manual = backup(MANUAL, 2);
  const kv = new MemoryKv();
  const copies = new FakeBackupObjects();
  const env = { BACKUPS: bucketOf(daily, manual), BACKUP_COPIES: copies };
  // Unbound: nothing, and no state.
  expect(await runSecondCopy({ BACKUPS: env.BACKUPS }, kv, NOW, false)).toBe(Infinity);
  expect(kv.values.size).toBe(0);
  expect(secondCopyFacts({ BACKUPS: env.BACKUPS }, kv).status).toBe('not_configured');
  kv.put(STATE_KEY, { last_key: DAILY, last_backup_at: NOW, job: null });
  // Held while a backup job runs.
  expect(await runSecondCopy(env, kv, NOW, true)).toBe(Infinity);
  expect(secondCopyDue(env, kv, true)).toBe(Infinity);
  expect(secondCopyDue(env, kv, false)).toBe(0);
  // The pull-back's check lists the daily root once, before the copy starts its job (a step that calls nothing).
  const first = await drive(env, kv, copies, NOW);
  expect(first.perStep).toEqual([0, OBJECTS_PER_STEP, daily.keys.length - OBJECTS_PER_STEP]);
  expect(copies.calls.map((call) => call.key)).toEqual([BACKUP_ROOT, ...daily.keys]);
  expect(kv.get<PullState>(PULL_KEY)).toMatchObject({ phase: 'done', outcome: 'none' });
  expect(secondCopyFacts(env, kv)).toEqual({
    status: 'ok',
    copied_at: first.at,
    backup_at: NOW,
    code: null,
    since: NOW,
  });
  // A manual backup completes: it is the newest, and is copied under manual/.
  kv.put(STATE_KEY, { last_key: MANUAL, last_backup_at: NOW + 4 * 3_600_000, job: null });
  expect(secondCopyFacts(env, kv).status).toBe('waiting');
  await drive(env, kv, copies, NOW + 4 * 3_600_000);
  // Its job first checks the daily copy (its manifest and three of its parts), then creates the manual one's objects.
  const later = copies.calls.slice(1 + daily.keys.length);
  expect(later.filter((call) => call.method === 'stat').map((call) => call.key)).toHaveLength(4);
  expect(later.filter((call) => call.method === 'stat')[0]?.key).toBe(`${DAILY}manifest.json`);
  expect(later.filter((call) => call.method === 'create').map((call) => call.key)).toEqual(manual.keys);
  expect(kv.get<CopyState>(COPY_KEY)?.missing ?? null).toBeNull();
  expect(kv.get<CopyState>(COPY_KEY)?.copied).toMatchObject({ prefix: MANUAL, backup_at: NOW + 4 * 3_600_000 });
});

test('finds a create whose answer was lost by its metadata, takes an existing key as copied, refuses a different one', async () => {
  const daily = backup(DAILY, 3);
  const kv = new MemoryKv();
  const copies = new FakeBackupObjects();
  const env = { BACKUPS: bucketOf(daily), BACKUP_COPIES: copies };
  kv.put(STATE_KEY, { last_key: DAILY, last_backup_at: NOW, job: null });
  const [first = '', second = '', , manifest = ''] = daily.keys;
  await copies.preload(second, Uint8Array.from(daily.objects.get(second) ?? []));
  await copies.preload(manifest, Uint8Array.from(new TextEncoder().encode('{"synthetic": "other"}')));
  copies.fault = { create: 1, land: true };
  // The pull-back's check finds the namespace's newest copy in the bucket; the copy's job starts a step later.
  const checked = await runSecondCopy(env, kv, NOW, false);
  expect(kv.get<PullState>(PULL_KEY)).toMatchObject({ phase: 'done', outcome: 'present', prefix: DAILY });
  const started = await runSecondCopy(env, kv, checked, false);
  expect(await runSecondCopy(env, kv, started, false)).toBe(started + RETRY_MS);
  await drive(env, kv, copies, started + RETRY_MS);
  expect(copies.calls.filter((call) => call.key === first).map((call) => call.method)).toEqual(['create', 'stat']);
  expect(copies.calls.filter((call) => call.key === second).map((call) => call.method)).toEqual(['create', 'stat']);
  expect(kv.get<CopyState>(COPY_KEY)).toMatchObject({
    job: null,
    copied: null,
    failed: { prefix: DAILY, code: 'copy_conflict' },
  });
  expect(secondCopyFacts(env, kv)).toMatchObject({ status: 'failed', code: 'copy_conflict' });
  expect(new TextDecoder().decode(copies.objects.get(manifest)?.bytes)).toBe('{"synthetic": "other"}');
});

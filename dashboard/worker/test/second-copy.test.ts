/**
 * Home's second copy (src/second-copy.ts over @ziyixi/backup-copy) on HomeState's real schema in node:sqlite, a bucket
 * in memory (test/backup-fixture.ts) and an in-memory BackupObjects: a real backup's parts in the manifest's order and
 * the manifest last, byte for byte and in bounded steps, and nothing but them; a create whose answer was lost found
 * again by its metadata, an existing key taken as copied and a different one refused; nothing while a backup job runs,
 * and nothing at all without the binding; the calls a step makes; and Home's own conditions. The workerd suite
 * (test/runtime/second-copy.test.ts) copies from HomeState's Alarm. Synthetic rows only.
 */
import { COPY_KEY, OBJECTS_PER_STEP, PULL_KEY, RETRY_MS, type CopyState, type PullState } from '@ziyixi/backup-copy';
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BACKUP_KEY,
  BACKUP_ROOT,
  BACKUP_STALE_MS,
  LATEST,
  MANIFEST,
  runBackup,
  SECOND_COPY_KEY,
  type BackupState,
} from '../src/backup.ts';
import { MAX_OUTBOUND_PER_ALARM } from '../src/op-queue.ts';
import {
  COPY_CALLS_PER_STEP,
  copyObjects,
  runSecondCopy,
  secondCopyConditions,
  secondCopyDue,
  secondCopyFacts,
  secondCopyStale,
} from '../src/second-copy.ts';
import {
  MemoryBucket,
  backupJob,
  closeStores,
  homeStore,
  json,
  seed,
  type Manifest,
  type SqliteStore,
} from './backup-fixture.ts';

const DAY = 86_400_000;
const SLOT = Date.parse('2026-11-28T05:47:00Z');
const PREFIX = 'backups/2026-11-28T054700Z/';
afterEach(closeStores);

/** A store with a one-time token a backup leaves out, and by default more parts than a copy step takes, backed up at SLOT. */
async function backedUp(
  runs = 3500,
): Promise<{ store: SqliteStore; bucket: MemoryBucket; manifest: Manifest; done: number }> {
  const store = homeStore();
  const bucket = new MemoryBucket();
  seed(store.database, runs);
  store.database
    .prepare('INSERT INTO ops_tokens (hash, item, etag, issued_at, expires_at, used_at) VALUES (?, 1, ?, ?, ?, NULL)')
    .run('0'.repeat(64), 'i1-1', SLOT, SLOT + DAY);
  const steps = await backupJob(store, bucket, SLOT);
  return { store, bucket, manifest: json<Manifest>(bucket, `${PREFIX}${MANIFEST}`), done: steps.at(-1)?.at ?? 0 };
}
const partKeys = (manifest: Manifest) => manifest.tables.flatMap((table) => table.parts.map((part) => part.key));
const copyState = (store: SqliteStore) => store.storage.kv.get<CopyState>(SECOND_COPY_KEY);
const pullState = (store: SqliteStore) => store.storage.kv.get<PullState>(PULL_KEY);

/** The pull-back's check, the first step with the binding: one listing of the namespace; answers the next step's time. */
async function checked(
  store: SqliteStore,
  bucket: MemoryBucket,
  copies: FakeBackupObjects,
  at: number,
): Promise<number> {
  const next = await runSecondCopy(store.storage, bucket.bucket, copies, at);
  expect(pullState(store)?.phase).toBe('done');
  expect(copies.calls.filter((call) => call.method === 'list').map((call) => call.key)).toEqual([BACKUP_ROOT]);
  return next;
}

/** Steps the copy from its job's next step to its end: the calls (R2 reads and BackupObjects calls) and creates of each. */
async function copy(
  store: SqliteStore,
  bucket: MemoryBucket,
  copies: FakeBackupObjects,
): Promise<{ calls: number[]; creates: number[]; at: number }> {
  const calls: number[] = [];
  const creates: number[] = [];
  for (let index = 0; index < 30; index++) {
    const job = copyState(store)?.job;
    if (!job) return { calls, creates, at: copyState(store)?.copied?.copied_at ?? 0 };
    const reads = bucket.calls.get,
      made = copies.calls.length;
    await runSecondCopy(store.storage, bucket.bucket, copies, job.next_at);
    calls.push(bucket.calls.get - reads + copies.calls.length - made);
    creates.push(copies.calls.slice(made).filter((call) => call.method === 'create').length);
  }
  throw new Error('The copy did not end');
}

describe("Home's second copy", () => {
  it("lists the manifest's parts in its order, and names what is wrong with one", async () => {
    const { manifest } = await backedUp(30);
    expect(copyObjects(JSON.stringify(manifest), PREFIX)).toEqual(
      manifest.tables.flatMap((table) => table.parts.map((part) => ({ key: part.key, bytes: part.bytes }))),
    );
    expect(copyObjects('[', PREFIX)).toBe('manifest_invalid');
    expect(copyObjects(JSON.stringify({ ...manifest, format: 'other' }), PREFIX)).toBe('manifest_invalid');
    const many = Array.from({ length: 10_001 }, (_, index) => ({
      key: `${PREFIX}tables/a/${String(index)}`,
      rows: 0,
      bytes: 0,
      sha256: '0'.repeat(64),
    }));
    expect(
      copyObjects(JSON.stringify({ ...manifest, tables: [{ name: 'a', rows: 0, bytes: 0, parts: many }] }), PREFIX),
    ).toBe('too_many_objects');
    // Its state is HomeState's KV key, which no backup holds; the workerd suite pins the step's bound.
    expect(SECOND_COPY_KEY).toBe(COPY_KEY);
    expect(OBJECTS_PER_STEP).toBe(10);
  });

  it('copies the newest backup after it completes: its parts, then its manifest, byte for byte, a bounded number a step', async () => {
    const { store, bucket, manifest, done } = await backedUp();
    const copies = new FakeBackupObjects();
    // After the backup's last step the pull-back's check finds no copy; the step after it starts the job and calls
    // nothing; its first step comes a second later.
    expect(secondCopyDue(store.storage, bucket.bucket, copies)).toBe(0);
    expect(await checked(store, bucket, copies, done + 1000)).toBe(done + 2000);
    expect(pullState(store)).toMatchObject({ outcome: 'none', prefix: null });
    const calls = copies.calls.length;
    expect(await runSecondCopy(store.storage, bucket.bucket, copies, done + 2000)).toBe(done + 3000);
    expect(copies.calls).toHaveLength(calls);
    expect(secondCopyFacts(store.storage, bucket.bucket, copies).status).toBe('copying');

    const { calls: perStep, creates, at } = await copy(store, bucket, copies);
    const expected = [...partKeys(manifest), `${PREFIX}${MANIFEST}`];
    expect(expected.length).toBeGreaterThan(OBJECTS_PER_STEP);
    expect(creates).toEqual(
      Array.from({ length: Math.ceil(expected.length / OBJECTS_PER_STEP) }, (_, step) =>
        Math.min(OBJECTS_PER_STEP, expected.length - step * OBJECTS_PER_STEP),
      ),
    );
    for (const count of perStep) expect(count).toBeLessThanOrEqual(COPY_CALLS_PER_STEP);
    expect(copies.calls.slice(calls).map((call) => call.key)).toEqual(expected);
    for (const key of expected) expect(copies.objects.get(key)?.bytes, key).toEqual(bucket.objects.get(key)?.data);
    // The backup as it is: nothing else, not latest.json, and no part of a table a backup leaves out.
    expect([...copies.objects.keys()].sort()).toEqual([...expected].sort());
    expect(copies.objects.has(LATEST)).toBe(false);
    expect(manifest.excluded.tables).toContain('ops_tokens');
    expect([...copies.objects.keys()].some((key) => key.includes('/ops_tokens/'))).toBe(false);

    const facts = secondCopyFacts(store.storage, bucket.bucket, copies);
    expect(facts).toEqual({ status: 'ok', copied_at: at, backup_at: done, code: null, since: done + 1000 });
    expect(secondCopyConditions(facts, at)).toEqual([]);
    // Nothing more until a newer backup completes.
    expect(secondCopyDue(store.storage, bucket.bucket, copies)).toBe(Infinity);
  });

  it('finds a create whose answer was lost by its metadata, takes an existing key as copied, and refuses a different one', async () => {
    const { store, bucket, manifest, done } = await backedUp(30);
    const copies = new FakeBackupObjects();
    const [first, second] = partKeys(manifest);
    if (first === undefined || second === undefined) throw new Error('Too few parts');
    // The second part is there already with the same bytes; the manifest's key holds other bytes.
    await copies.preload(second, new Uint8Array(bucket.objects.get(second)?.data ?? []));
    const other = new Uint8Array(new TextEncoder().encode('{"other": "synthetic"}'));
    await copies.preload(`${PREFIX}${MANIFEST}`, other);
    // The first create lands but its answer is lost: the step is tried again a minute later, its metadata read first.
    copies.fault = { create: 1, land: true };
    // The pull-back's check finds the namespace's newest copy (the manifest's key) in the bucket and reads nothing.
    await runSecondCopy(store.storage, bucket.bucket, copies, await checked(store, bucket, copies, done + 1000));
    expect(pullState(store)).toMatchObject({ outcome: 'present', prefix: PREFIX });
    const at = copyState(store)?.job?.next_at ?? 0;
    await runSecondCopy(store.storage, bucket.bucket, copies, at);
    expect(copyState(store)?.job).toMatchObject({ errors: 1, stat_first: true, offset: 0, next_at: at + RETRY_MS });
    await copy(store, bucket, copies);
    const of = (key: string) => copies.calls.filter((call) => call.key === key).map((call) => call.method);
    expect(of(first)).toEqual(['create', 'stat']);
    expect(of(second)).toEqual(['create', 'stat']);
    expect(copyState(store)).toMatchObject({
      job: null,
      copied: null,
      failed: { prefix: PREFIX, code: 'copy_conflict', jobs: 1 },
    });
    // Never overwritten.
    expect(copies.objects.get(`${PREFIX}${MANIFEST}`)?.bytes).toEqual(other);
    const facts = secondCopyFacts(store.storage, bucket.bucket, copies);
    expect(facts).toMatchObject({ status: 'failed', code: 'copy_conflict', copied_at: null });
    expect(secondCopyConditions(facts, at)).toEqual([
      { code: 'second_copy_failed', severity: 'warning', metrics: { copy_conflict: 1 } },
    ]);
    // A failed job is tried again an hour later from where it stopped.
    expect(secondCopyDue(store.storage, bucket.bucket, copies)).toBeGreaterThan(at + RETRY_MS);
  });

  it('copies nothing while a backup job runs, and nothing at all without the binding', async () => {
    const { store, bucket, done } = await backedUp(30);
    // Without the binding: no state, no condition.
    expect(await runSecondCopy(store.storage, bucket.bucket, undefined, done + 1000)).toBe(Infinity);
    expect(copyState(store)).toBeUndefined();
    expect(secondCopyDue(store.storage, bucket.bucket, undefined)).toBe(Infinity);
    const unconfigured = secondCopyFacts(store.storage, bucket.bucket, undefined);
    expect(unconfigured.status).toBe('not_configured');
    expect(secondCopyConditions(unconfigured, done + 10 * DAY)).toEqual([]);
    expect(secondCopyFacts(store.storage, undefined, new FakeBackupObjects()).status).toBe('not_configured');

    // The next day's job has started (its first step planned and stored the parts) before the copy's first step.
    const copies = new FakeBackupObjects();
    await runSecondCopy(store.storage, bucket.bucket, copies, await checked(store, bucket, copies, done + 1000));
    const made = copies.calls.length;
    const next = store.storage.kv.get<BackupState>(BACKUP_KEY)?.next_run ?? 0;
    await runBackup(store.storage, bucket.bucket, next);
    expect(store.storage.kv.get<BackupState>(BACKUP_KEY)?.job).not.toBeNull();
    expect(secondCopyDue(store.storage, bucket.bucket, copies)).toBe(Infinity);
    expect(await runSecondCopy(store.storage, bucket.bucket, copies, next + 500)).toBe(Infinity);
    expect(copies.calls).toHaveLength(made);
    expect(copyState(store)?.job).toMatchObject({ prefix: PREFIX, steps: 0 });
  });

  it("makes at most COPY_CALLS_PER_STEP calls a step even when every key is there already, within an Alarm's bound", async () => {
    const { store, bucket, manifest, done } = await backedUp();
    const copies = new FakeBackupObjects();
    for (const key of [...partKeys(manifest), `${PREFIX}${MANIFEST}`])
      await copies.preload(key, new Uint8Array(bucket.objects.get(key)?.data ?? []));
    await runSecondCopy(store.storage, bucket.bucket, copies, await checked(store, bucket, copies, done + 1000));
    const { calls } = await copy(store, bucket, copies);
    // The manifest, and per object its read, its create and the metadata read after the conflict.
    expect(calls[0]).toBe(1 + 3 * OBJECTS_PER_STEP);
    for (const count of calls) expect(count).toBeLessThanOrEqual(COPY_CALLS_PER_STEP);
    expect(copyState(store)).toMatchObject({ job: null, copied: { prefix: PREFIX } });
    expect(COPY_CALLS_PER_STEP).toBeLessThanOrEqual(MAX_OUTBOUND_PER_ALARM);
  });

  it("pulls the namespace's newest copy back into a new account's empty bucket, byte for byte, within an Alarm's bound", async () => {
    const { bucket: old, manifest } = await backedUp();
    const copies = new FakeBackupObjects();
    const keys = [...partKeys(manifest), `${PREFIX}${MANIFEST}`];
    for (const key of keys) await copies.preload(key, new Uint8Array(old.objects.get(key)?.data ?? []));
    // A new object over a new, empty bucket: no backup, no copy state.
    const store = homeStore();
    const bucket = new MemoryBucket();
    const calls: number[] = [];
    let at = SLOT + DAY;
    for (let step = 0; step < 30 && pullState(store)?.phase !== 'done'; step++) {
      const before = bucket.calls.get + bucket.calls.head + bucket.calls.put + bucket.calls.list,
        made = copies.calls.length;
      at = Math.max(await runSecondCopy(store.storage, bucket.bucket, copies, at), at);
      calls.push(
        bucket.calls.get +
          bucket.calls.head +
          bucket.calls.put +
          bucket.calls.list -
          before +
          copies.calls.length -
          made,
      );
    }
    expect(pullState(store)).toMatchObject({
      phase: 'done',
      outcome: 'pulled',
      prefix: PREFIX,
      created: keys.length,
      existing: 0,
    });
    for (const count of calls) expect(count).toBeLessThanOrEqual(COPY_CALLS_PER_STEP);
    // The backup as it was, the manifest after its parts and latest.json last, so the restore that names no backup finds it.
    expect([...bucket.objects.keys()]).toEqual([...keys, LATEST]);
    for (const key of keys) expect(bucket.objects.get(key)?.data, key).toEqual(old.objects.get(key)?.data);
    expect(json<{ key: string }>(bucket, LATEST)).toEqual({ key: PREFIX });
    // Nothing written into the namespace, and no copy of its own until a backup completes here.
    expect(copies.calls.filter((call) => call.method === 'create')).toEqual([]);
    expect(copyState(store)?.copied ?? null).toBeNull();
  });

  it("raises Home's own warnings: a failed job by its code, a copy older than backup_stale's bound, none that long after the binding", () => {
    const at = SLOT + DAY;
    expect(secondCopyConditions(null, at)).toEqual([]);
    const ok = { status: 'ok' as const, copied_at: at - 1000, backup_at: at - 2000, code: null, since: at - 5 * DAY };
    expect(secondCopyConditions(ok, at)).toEqual([]);
    expect(secondCopyConditions(ok, at - 2000 + BACKUP_STALE_MS + 1000)).toEqual([
      {
        code: 'second_copy_stale',
        severity: 'warning',
        metrics: { age_seconds: BACKUP_STALE_MS / 1000 + 1, has_copy: 1 },
      },
    ]);
    const none = {
      status: 'waiting' as const,
      copied_at: null,
      backup_at: null,
      code: null,
      since: at - BACKUP_STALE_MS - 1,
    };
    expect(secondCopyConditions(none, at)).toEqual([
      { code: 'second_copy_stale', severity: 'warning', metrics: { has_copy: 0 } },
    ]);
    expect(secondCopyConditions({ ...ok, status: 'failed', code: 'quota_exceeded' }, at)).toEqual([
      { code: 'second_copy_failed', severity: 'warning', metrics: { quota_exceeded: 1 } },
    ]);
    // What GetBackupStatus and the overview say of it: stale exactly when the warning is raised.
    expect(secondCopyStale(ok, at)).toBe(false);
    expect(secondCopyStale(ok, at - 2000 + BACKUP_STALE_MS + 1000)).toBe(true);
    expect(secondCopyStale(none, at)).toBe(true);
    expect(secondCopyStale({ ...ok, status: 'failed', code: 'quota_exceeded' }, at)).toBe(false);
  });
});

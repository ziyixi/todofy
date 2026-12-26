/**
 * The copy engine (src/copy.ts) over an in-memory bucket and BackupObjects namespace: parts then the manifest, bounded
 * steps, a create that landed found by its metadata, an existing key, a different one refused, refusals, retries,
 * shared objects copied once (by the last copy's manifest, or by a listing of the namespace), objects under a target
 * key, a newer backup taking the place of a deleted one, and nothing while held. Synthetic only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTINUE_MS,
  COPY_KEY,
  copyDue,
  FAILED_RETRY_MS,
  LIST_PAGE,
  MAX_ERRORS,
  MAX_FAILED_JOBS,
  MAX_MANIFEST_BYTES,
  MAX_OBJECTS,
  OBJECTS_PER_STEP,
  OUTAGE_RETRY_MS,
  RETRY_MS,
  runCopy,
  type CopyDeps,
  type CopyState,
  type Newest,
} from '../src/index.ts';
import { FakeBackupObjects, MemoryKv } from '../src/testing.ts';
import { dropboxHash, MemoryBucket, putBackup, putSnapshot, snapshotSource, source, synthetic } from './helpers.ts';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const FIRST = 'backups/2026-11-28T100000Z/';
const SECOND = 'backups/2026-11-29T100000Z/';
const DAY = 86_400_000;

let bucket: MemoryBucket;
let copies: FakeBackupObjects;
let kv: MemoryKv;
beforeEach(() => {
  bucket = new MemoryBucket();
  copies = new FakeBackupObjects();
  kv = new MemoryKv();
});

const newest = (prefix: string, at = T0): Newest => ({ prefix, backup_at: at });
const deps = (latest: Newest | null, overrides: Partial<CopyDeps> = {}): CopyDeps => ({
  kv,
  copies,
  source: source(bucket),
  newest: latest,
  ...overrides,
});
const state = () => kv.get<CopyState>(COPY_KEY);
const creates = () => copies.calls.filter((call) => call.method === 'create').map((call) => call.key);

/** Runs the copy at each due time from `now` until no job runs; answers the steps taken and the last time. */
async function drive(latest: Newest | null, now = T0, limit = 50): Promise<{ steps: number; now: number }> {
  let at = now;
  for (let calls = 0; calls < limit; calls++) {
    const due = await runCopy(deps(latest), at);
    if (!state()?.job) return { steps: calls, now: at };
    at = Math.max(due, at);
  }
  throw new Error('the copy did not end');
}

it('without the binding or the bucket it does nothing and stores nothing', async () => {
  putBackup(bucket, FIRST, [10]);
  expect(await runCopy(deps(newest(FIRST), { copies: undefined }), T0)).toBe(Infinity);
  expect(await runCopy(deps(newest(FIRST), { source: source(undefined) }), T0)).toBe(Infinity);
  expect(copyDue(deps(newest(FIRST), { copies: undefined }))).toBe(Infinity);
  expect(kv.values.size).toBe(0);
  expect(bucket.reads).toEqual([]);
});

it('copies the parts in order, then the manifest, byte for byte, OBJECTS_PER_STEP a step', async () => {
  const manifest = putBackup(
    bucket,
    FIRST,
    Array.from({ length: 23 }, (_, index) => 100 + index),
  );
  // The first call starts the job; its first step comes a second later.
  expect(await runCopy(deps(newest(FIRST)), T0)).toBe(T0 + CONTINUE_MS);
  expect(state()?.job).toMatchObject({ prefix: FIRST, offset: 0 });
  expect(creates()).toEqual([]);
  const perStep: number[] = [];
  let at = T0 + CONTINUE_MS;
  while (state()?.job) {
    const before = creates().length;
    at = await runCopy(deps(newest(FIRST)), at);
    perStep.push(creates().length - before);
  }
  expect(perStep).toEqual([10, 10, 4]);
  expect(Math.max(...perStep)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
  expect(creates()).toEqual([...manifest.parts.map((part) => part.key), `${FIRST}manifest.json`]);
  for (const [key, stored] of bucket.objects) {
    const copy = copies.objects.get(key);
    expect(copy?.bytes, key).toEqual(stored.bytes);
    expect(copy?.hash, key).toBe(dropboxHash(stored.bytes));
  }
  expect(state()).toMatchObject({ job: null, failed: null, copied: { prefix: FIRST, backup_at: T0, objects: 24 } });
  // Nothing more to copy until a newer backup completes.
  expect(at).toBe(Infinity);
  expect(copyDue(deps(newest(FIRST)))).toBe(Infinity);
  expect(await runCopy(deps(newest(FIRST)), T0 + 60_000)).toBe(Infinity);
  expect(creates()).toHaveLength(24);
});

it('reads at most STEP_BYTES of objects a step, at least one, and streams a large object in two reads', async () => {
  const mib = 1 << 20;
  putBackup(bucket, FIRST, [20 * mib, 20 * mib, 5 * mib, 3 * mib]);
  await runCopy(deps(newest(FIRST)), T0);
  const perStep: number[] = [];
  let at = T0 + CONTINUE_MS;
  while (state()?.job) {
    const before = creates().length;
    at = await runCopy(deps(newest(FIRST)), at);
    perStep.push(creates().length - before);
  }
  // 20 (a second 20 would pass 32 MiB), then 20 + 5 + 3 + the manifest.
  expect(perStep).toEqual([1, 4]);
  // A part above 4 MiB is read twice (its hash, then the stream); one that fits a block once; the manifest each step.
  const reads = (key: string) => bucket.reads.filter((read) => read === key).length;
  expect(reads(`${FIRST}t/00001.ndjson.gz`)).toBe(2);
  expect(reads(`${FIRST}t/00004.ndjson.gz`)).toBe(1);
  expect(reads(`${FIRST}manifest.json`)).toBe(2 + 1);
  for (const key of [`${FIRST}t/00001.ndjson.gz`, `${FIRST}t/00003.ndjson.gz`]) {
    const stored = bucket.objects.get(key)?.bytes ?? new Uint8Array();
    expect(copies.objects.get(key)?.hash).toBe(dropboxHash(stored));
  }
});

it('an object that changed between its two reads fails the step, which is tried again', async () => {
  putBackup(bucket, FIRST, [6 << 20]);
  await runCopy(deps(newest(FIRST)), T0);
  const key = `${FIRST}t/00001.ndjson.gz`;
  const original = bucket.get.bind(bucket);
  let reads = 0;
  bucket.get = (name, options) => {
    if (name === key && ++reads === 2) bucket.put(key, synthetic(6 << 20, 7));
    return original(name, options);
  };
  expect(await runCopy(deps(newest(FIRST)), T0 + CONTINUE_MS)).toBe(T0 + CONTINUE_MS + RETRY_MS);
  expect(state()?.job).toMatchObject({ errors: 1, stat_first: true, offset: 0 });
  expect(creates()).toEqual([]);
});

it('after a create whose answer was lost, the next step finds the object by its metadata and does not send it again', async () => {
  putBackup(bucket, FIRST, [10, 20, 30]);
  await runCopy(deps(newest(FIRST)), T0);
  copies.fault = { create: 1, land: true };
  const failed = await runCopy(deps(newest(FIRST)), T0 + CONTINUE_MS);
  expect(failed).toBe(T0 + CONTINUE_MS + RETRY_MS);
  expect(state()?.job).toMatchObject({ offset: 0, errors: 1, stat_first: true });
  await drive(newest(FIRST), failed);
  // The first part was sent once (it landed); the retry read its metadata, then went on.
  expect(creates()).toEqual([
    `${FIRST}t/00001.ndjson.gz`,
    `${FIRST}t/00002.ndjson.gz`,
    `${FIRST}t/00003.ndjson.gz`,
    `${FIRST}manifest.json`,
  ]);
  expect(copies.calls.filter((call) => call.method === 'stat').map((call) => call.key)).toEqual([
    `${FIRST}t/00001.ndjson.gz`,
  ]);
  expect(state()?.copied).toMatchObject({ prefix: FIRST });
  expect(state()?.job).toBeNull();
});

it('after a create that failed before it landed, the metadata finds nothing and the object is created', async () => {
  putBackup(bucket, FIRST, [10]);
  await runCopy(deps(newest(FIRST)), T0);
  copies.fault = { create: 1 };
  const failed = await runCopy(deps(newest(FIRST)), T0 + CONTINUE_MS);
  await drive(newest(FIRST), failed);
  expect(creates()).toEqual([`${FIRST}t/00001.ndjson.gz`, `${FIRST}t/00001.ndjson.gz`, `${FIRST}manifest.json`]);
  expect(copies.objects.has(`${FIRST}t/00001.ndjson.gz`)).toBe(true);
});

it('an existing key with the same bytes is that object copied before; a different one is refused and never overwritten', async () => {
  putBackup(bucket, FIRST, [10, 20]);
  const same = bucket.objects.get(`${FIRST}t/00001.ndjson.gz`)?.bytes ?? new Uint8Array();
  await copies.preload(`${FIRST}t/00001.ndjson.gz`, same);
  await copies.preload(`${FIRST}t/00002.ndjson.gz`, synthetic(20, 99));
  await drive(newest(FIRST));
  expect(state()).toMatchObject({
    job: null,
    copied: null,
    failed: { prefix: FIRST, code: 'copy_conflict', jobs: 1, offset: 1 },
  });
  expect(copies.objects.get(`${FIRST}t/00002.ndjson.gz`)?.bytes).toEqual(synthetic(20, 99));
  expect(copies.objects.has(`${FIRST}manifest.json`)).toBe(false);
});

it('a failed job is tried again from where it stopped an hour later, three times for a backup, then waits for a newer one', async () => {
  putBackup(bucket, FIRST, [10, 20]);
  await copies.preload(`${FIRST}t/00002.ndjson.gz`, synthetic(20, 99));
  let { now } = await drive(newest(FIRST));
  for (let jobs = 1; jobs < MAX_FAILED_JOBS; jobs++) {
    expect(copyDue(deps(newest(FIRST)))).toBe(now + FAILED_RETRY_MS);
    expect(await runCopy(deps(newest(FIRST)), now + FAILED_RETRY_MS - 1)).toBe(now + FAILED_RETRY_MS);
    expect(state()?.job).toBeNull();
    const retried = await drive(newest(FIRST), now + FAILED_RETRY_MS);
    now = retried.now;
    expect(state()?.failed).toMatchObject({ code: 'copy_conflict', jobs: jobs + 1, offset: 1 });
  }
  expect(copyDue(deps(newest(FIRST)))).toBe(Infinity);
  expect(await runCopy(deps(newest(FIRST)), now + 10 * FAILED_RETRY_MS)).toBe(Infinity);
  // The retries resumed at the refused part: the first was created once.
  expect(creates().filter((key) => key === `${FIRST}t/00001.ndjson.gz`)).toHaveLength(1);
  // A newer backup is copied, and its success clears the failure.
  putBackup(bucket, SECOND, [10], [], 2);
  await drive(newest(SECOND, T0 + 86_400_000), now + 10 * FAILED_RETRY_MS);
  expect(state()).toMatchObject({ failed: null, copied: { prefix: SECOND } });
});

it('three failed steps in a row end the job with storage_error', async () => {
  putBackup(bucket, FIRST, [10]);
  await runCopy(deps(newest(FIRST)), T0);
  copies.fault = { create: MAX_ERRORS };
  let at = T0 + CONTINUE_MS;
  for (let step = 1; step <= MAX_ERRORS; step++) at = await runCopy(deps(newest(FIRST)), at);
  expect(state()).toMatchObject({ job: null, failed: { code: 'storage_error', jobs: 1, offset: 0 } });
  expect(at).toBe(T0 + CONTINUE_MS + 2 * RETRY_MS + FAILED_RETRY_MS);
});

it('a day without Storage: the copy goes on every 3 hours after its three jobs, and is done hours after it ends', async () => {
  putBackup(bucket, FIRST, [10, 20]);
  const back = T0 + 86_400_000;
  let now = T0;
  for (let next = now; next !== Infinity; now = next === Infinity ? now : next) {
    copies.fault = now < back ? { create: Infinity } : {};
    next = await runCopy(deps(newest(FIRST)), now);
    if (state()?.copied === null) expect(next - now).toBeLessThanOrEqual(OUTAGE_RETRY_MS);
  }
  // Never given up, and few calls into the outage: three steps for each job.
  expect(creates().length).toBeLessThan(50);
  expect(state()).toMatchObject({ failed: null, copied: { prefix: FIRST } });
  expect(now - back).toBeLessThan(OUTAGE_RETRY_MS + 60_000);
  expect(copies.objects.has(`${FIRST}manifest.json`)).toBe(true);
});

it("ends at once on Storage's refusals, and on a key, size or object the backup cannot hold", async () => {
  const cases: [string, string][] = [
    ['CALLER_NOT_ALLOWED', 'caller_not_allowed'],
    ['QUOTA_EXCEEDED', 'quota_exceeded'],
    ['UPLOAD_TOO_LARGE', 'object_too_large'],
    ['BAD_REQUEST', 'bad_request'],
  ];
  for (const [reason, code] of cases) {
    bucket = new MemoryBucket();
    copies = new FakeBackupObjects();
    kv = new MemoryKv();
    putBackup(bucket, FIRST, [10]);
    copies.fault = { create: 1, reason };
    await drive(newest(FIRST));
    expect(state()?.failed?.code, reason).toBe(code);
  }
  const ending = async (prepare: () => void, code: string) => {
    bucket = new MemoryBucket();
    copies = new FakeBackupObjects();
    kv = new MemoryKv();
    putBackup(bucket, FIRST, [10, 20]);
    prepare();
    await drive(newest(FIRST));
    expect(state()?.failed?.code).toBe(code);
    expect(copies.objects.has(`${FIRST}manifest.json`)).toBe(false);
  };
  await ending(() => {
    bucket.objects.delete(`${FIRST}t/00002.ndjson.gz`);
  }, 'part_missing');
  await ending(() => {
    bucket.put(`${FIRST}t/00002.ndjson.gz`, synthetic(21));
  }, 'part_mismatch');
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, '{"parts": "no"}');
  }, 'manifest_invalid');
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, JSON.stringify({ parts: [], padding: ' '.repeat(MAX_MANIFEST_BYTES) }));
  }, 'manifest_invalid');
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, 'not json');
  }, 'manifest_invalid');
  await ending(() => {
    bucket.objects.delete(`${FIRST}manifest.json`);
  }, 'manifest_missing');
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, JSON.stringify({ parts: [{ key: `${FIRST}../escape`, bytes: 1 }] }));
  }, 'key_invalid');
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, JSON.stringify({ parts: [{ key: `${FIRST}huge`, bytes: (32 << 20) + 1 }] }));
  }, 'object_too_large');
  const named = (length: number) =>
    JSON.stringify({ parts: Array.from({ length }, (_, index) => ({ key: `${FIRST}p${String(index)}`, bytes: 1 })) });
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, named(MAX_OBJECTS + 1));
  }, 'too_many_objects');
  // Exactly MAX_OBJECTS named objects (the apps' own verification accepts as many) pass the cap: here none is there.
  await ending(() => {
    bucket.put(`${FIRST}manifest.json`, named(MAX_OBJECTS));
  }, 'part_missing');
});

it('a matching hash with the wrong byte count does not confirm a create', async () => {
  putBackup(bucket, FIRST, [10]);
  vi.spyOn(copies, 'create').mockImplementationOnce(async (_key, size, hash, body) => {
    await body.cancel();
    return { size_bytes: size + 1, content_hash: hash };
  });
  const at = await runCopy(deps(newest(FIRST)), T0);
  expect(await runCopy(deps(newest(FIRST)), at)).toBe(at + RETRY_MS);
  expect(state()).toMatchObject({ copied: null, job: { offset: 0, stat_first: true } });
  expect(copies.objects.size).toBe(0);
});

it('credits the copy that finished while a newer backup was made', async () => {
  putBackup(bucket, FIRST, [10]);
  const at = await runCopy(deps(newest(FIRST)), T0);
  putBackup(bucket, SECOND, [20]);
  await runCopy(deps(newest(SECOND, T0 + DAY)), at + DAY);
  expect(state()).toMatchObject({
    copied: { prefix: FIRST, backup_at: T0 },
    job: { prefix: SECOND, offset: 0 },
  });
});

it('keeps a conflict on an earlier copy and starts the new one at its own first part', async () => {
  putBackup(bucket, FIRST, [10, 20]);
  await copies.preload(FIRST + 't/00002.ndjson.gz', synthetic(7));
  const at = await runCopy(deps(newest(FIRST)), T0);
  putBackup(bucket, SECOND, [30]);
  const later = newest(SECOND, T0 + DAY);
  const next = await runCopy(deps(later), at + DAY);
  expect(state()).toMatchObject({
    failed: { prefix: FIRST, code: 'copy_conflict', offset: 1 },
    job: { prefix: SECOND, offset: 0 },
  });
  await drive(later, next);
  expect(copies.objects.has(SECOND + 't/00001.ndjson.gz')).toBe(true);
});

it('only skips an object the new manifest also marks as shared', async () => {
  putBackup(bucket, FIRST, [], ['a', 'b']);
  await drive(newest(FIRST));
  const manifest = putBackup(bucket, SECOND, [], ['b']);
  bucket.put(SECOND + 'manifest.json', JSON.stringify({ ...manifest, parts: [{ key: 'shared/a', bytes: 64 }] }));
  await drive(newest(SECOND, T0 + DAY), T0 + DAY);
  expect(creates().filter((key) => key.startsWith('shared/'))).toEqual(['shared/a', 'shared/b', 'shared/a']);
});

it('a backup deleted for a newer one is left for it, without a failure', async () => {
  putBackup(bucket, FIRST, [10, 20]);
  await runCopy(deps(newest(FIRST)), T0);
  // The retention deleted the first backup once the second completed.
  putBackup(bucket, SECOND, [30], [], 2);
  for (const key of [...bucket.objects.keys()]) if (key.startsWith(FIRST)) bucket.objects.delete(key);
  const later = newest(SECOND, T0 + 3_600_000);
  const due = await runCopy(deps(later), T0 + CONTINUE_MS);
  expect(state()).toMatchObject({ failed: null, copied: null, job: { prefix: SECOND, offset: 0 } });
  expect(due).toBe(T0 + 2 * CONTINUE_MS);
  await drive(later, due);
  expect(state()).toMatchObject({ failed: null, copied: { prefix: SECOND, backup_at: T0 + 3_600_000 } });
  expect(creates()).toEqual([`${SECOND}t/00001.ndjson.gz`, `${SECOND}manifest.json`]);
});

it('copies a shared object once: a later backup skips what the last complete copy named', async () => {
  putBackup(bucket, FIRST, [10], ['a.json', 'b.json']);
  await drive(newest(FIRST));
  putBackup(bucket, SECOND, [10], ['a.json', 'b.json', 'c.json'], 2);
  await drive(newest(SECOND, T0 + 86_400_000), T0 + 86_400_000);
  expect(creates().filter((key) => key.startsWith('shared/'))).toEqual([
    'shared/a.json',
    'shared/b.json',
    'shared/c.json',
  ]);
  expect(state()?.copied).toMatchObject({ prefix: SECOND, objects: 5 });
  // Without the last copy's manifest (deleted from the bucket), a shared object already there is found by its create.
  bucket.objects.delete(`${SECOND}manifest.json`);
  const revision = copies.objects.get('shared/a.json')?.revision;
  const third = 'backups/2026-11-30T100000Z/';
  putBackup(bucket, third, [10], ['a.json'], 3);
  await drive(newest(third, T0 + 2 * 86_400_000), T0 + 2 * 86_400_000);
  expect(state()).toMatchObject({ failed: null, copied: { prefix: third } });
  expect(creates().filter((key) => key === 'shared/a.json')).toHaveLength(2);
  expect(copies.objects.get('shared/a.json')?.revision).toBe(revision);
});

it('puts a shared object back that the check found gone from the namespace, and sends the others no second time', async () => {
  const shared = ['a.json', 'b.json', 'c.json'];
  putBackup(bucket, FIRST, [10], shared);
  await drive(newest(FIRST));
  copies.objects.delete('shared/c.json');
  const sent = creates().length;
  putBackup(bucket, SECOND, [10], shared, 2);
  await drive(newest(SECOND, T0 + DAY), T0 + DAY);
  expect(state()).toMatchObject({ failed: null, copied: { prefix: SECOND }, missing: { prefix: FIRST, files: 1 } });
  expect(copies.objects.get('shared/c.json')?.bytes).toEqual(bucket.objects.get('shared/c.json')?.bytes);
  expect(creates().slice(sent)).toEqual([`${SECOND}t/00001.ndjson.gz`, 'shared/c.json', `${SECOND}manifest.json`]);
  // The copy is whole again: the next check clears the warning, and its manifest is believed.
  const third = 'backups/2026-11-30T100000Z/';
  putBackup(bucket, third, [10], shared, 3);
  await drive(newest(third, T0 + 2 * DAY), T0 + 2 * DAY);
  expect(state()).toMatchObject({ copied: { prefix: third }, missing: null });
  expect(creates().slice(-2)).toEqual([`${third}t/00001.ndjson.gz`, `${third}manifest.json`]);
});

it('checks the last complete copy before copying the next backup: its manifest and parts spread over its list', async () => {
  putBackup(bucket, FIRST, [10, 11, 12, 13, 14]);
  await drive(newest(FIRST));
  // The first job had no complete copy to check.
  expect(copies.calls.filter((call) => call.method === 'stat')).toEqual([]);
  const stats = () => copies.calls.filter((call) => call.method === 'stat').map((call) => call.key);
  putBackup(bucket, SECOND, [10], [], 2);
  await drive(newest(SECOND, T0 + 86_400_000), T0 + 86_400_000);
  expect(stats()).toEqual([
    `${FIRST}manifest.json`,
    `${FIRST}t/00001.ndjson.gz`,
    `${FIRST}t/00003.ndjson.gz`,
    `${FIRST}t/00005.ndjson.gz`,
  ]);
  expect(state()?.missing ?? null).toBeNull();

  // A part of the newest copy gone from the namespace, its manifest replaced by one of another size: both count.
  copies.objects.delete(`${SECOND}t/00001.ndjson.gz`);
  const manifest = copies.objects.get(`${SECOND}manifest.json`);
  if (manifest) copies.objects.set(`${SECOND}manifest.json`, { ...manifest, bytes: new Uint8Array(1) });
  const third = 'backups/2026-11-30T100000Z/';
  putBackup(bucket, third, [10], [], 3);
  await drive(newest(third, T0 + 2 * 86_400_000), T0 + 2 * 86_400_000);
  expect(state()).toMatchObject({ failed: null, copied: { prefix: third }, missing: { prefix: SECOND, files: 2 } });

  // A check whose call fails changes nothing; the next one that finds the copy whole clears it.
  const fourth = 'backups/2026-12-01T100000Z/';
  putBackup(bucket, fourth, [10], [], 4);
  const stat = copies.stat.bind(copies);
  copies.stat = () => Promise.reject(new Error('UNAVAILABLE'));
  await drive(newest(fourth, T0 + 3 * 86_400_000), T0 + 3 * 86_400_000);
  copies.stat = stat;
  expect(state()).toMatchObject({ failed: null, copied: { prefix: fourth }, missing: { prefix: SECOND, files: 2 } });
  const fifth = 'backups/2026-12-02T100000Z/';
  putBackup(bucket, fifth, [10], [], 5);
  await drive(newest(fifth, T0 + 4 * 86_400_000), T0 + 4 * 86_400_000);
  expect(state()).toMatchObject({ copied: { prefix: fifth }, missing: null });
});

it('while held it takes no step and starts no job', async () => {
  putBackup(bucket, FIRST, [10]);
  expect(await runCopy(deps(newest(FIRST)), T0, true)).toBe(Infinity);
  expect(state()).toMatchObject({ since: T0, job: null });
  expect(copyDue(deps(newest(FIRST)), true)).toBe(Infinity);
  await runCopy(deps(newest(FIRST)), T0);
  expect(await runCopy(deps(newest(FIRST)), T0 + CONTINUE_MS, true)).toBe(Infinity);
  expect(creates()).toEqual([]);
  expect(state()?.job).toMatchObject({ offset: 0, steps: 0 });
  expect(bucket.reads).toEqual([]);
});

it('nothing is read while idle: no backup, or the newest one copied', async () => {
  expect(await runCopy(deps(null), T0)).toBe(Infinity);
  expect(copyDue(deps(null))).toBe(Infinity);
  putBackup(bucket, FIRST, [10]);
  await drive(newest(FIRST));
  const reads = bucket.reads.length;
  expect(await runCopy(deps(newest(FIRST)), T0 + 1)).toBe(Infinity);
  expect(bucket.reads).toHaveLength(reads);
});

describe('a snapshot whose object files the namespace keeps once (a source with targets and a listed prefix)', () => {
  const SNAP1 = 'snapshots/2026-11-28/one/';
  const SNAP2 = 'snapshots/2026-11-29/two/';
  const SNAP3 = 'snapshots/2026-11-30/three/';
  const snapDeps = (latest: Newest | null): CopyDeps => ({
    kv,
    copies,
    source: snapshotSource(bucket),
    newest: latest,
  });
  async function driveSnap(latest: Newest, now: number, limit = 400): Promise<number> {
    let at = now;
    for (let calls = 0; calls < limit; calls++) {
      const due = await runCopy(snapDeps(latest), at);
      if (!state()?.job) return at;
      at = Math.max(due, at);
    }
    throw new Error('the copy did not end');
  }
  const lists = () => copies.calls.filter((call) => call.method === 'list');

  it("creates each object file once under its target: the first copy lists, a later one reads the last copy's manifest", async () => {
    putSnapshot(bucket, SNAP1, ['a.bin', 'b.bin']);
    await driveSnap(newest(SNAP1), T0);
    // An empty namespace: one listing page, then the object files under objects/, the control file and the manifest.
    expect(lists().map((call) => call.key)).toEqual(['objects/']);
    expect(creates()).toEqual(['objects/a.bin', 'objects/b.bin', `${SNAP1}control-1.json`, `${SNAP1}manifest.json`]);
    expect(copies.objects.get('objects/a.bin')?.bytes).toEqual(bucket.objects.get(`${SNAP1}objects/a.bin`)?.bytes);
    expect(state()).toMatchObject({ failed: null, copied: { prefix: SNAP1, objects: 4 } });

    // The next day: the last complete copy's manifest says a and b are there; nothing is listed, only c is created.
    putSnapshot(bucket, SNAP2, ['a.bin', 'b.bin', 'c.bin'], [10], 2);
    await driveSnap(newest(SNAP2, T0 + DAY), T0 + DAY);
    expect(lists()).toHaveLength(1);
    expect(creates().slice(4)).toEqual(['objects/c.bin', `${SNAP2}control-1.json`, `${SNAP2}manifest.json`]);
    expect(state()?.copied).toMatchObject({ prefix: SNAP2, objects: 5 });

    // That manifest gone from the bucket (its retention): the namespace is listed once, and only d is created.
    bucket.objects.delete(`${SNAP2}manifest.json`);
    putSnapshot(bucket, SNAP3, ['a.bin', 'c.bin', 'd.bin'], [10], 3);
    await driveSnap(newest(SNAP3, T0 + 2 * DAY), T0 + 2 * DAY);
    expect(lists()).toHaveLength(2);
    expect(creates().slice(7)).toEqual(['objects/d.bin', `${SNAP3}control-1.json`, `${SNAP3}manifest.json`]);
    // No create met its key; the only stats are each job's check of the last complete copy (its manifest and files at
    // their targets; without its manifest in the bucket, only its manifest).
    expect(copies.calls.filter((call) => call.method === 'stat').map((call) => call.key)).toEqual([
      `${SNAP1}manifest.json`,
      'objects/a.bin',
      'objects/b.bin',
      `${SNAP1}control-1.json`,
      `${SNAP2}manifest.json`,
    ]);
    expect(state()).toMatchObject({ failed: null, copied: { prefix: SNAP3 }, missing: null });
  });

  /** 30 object files, the namespace holding the first 20 (an earlier copy whose state the object lost) and 1,480 others. */
  async function crowded(): Promise<string[]> {
    const names = Array.from({ length: 30 }, (_, index) => `n${String(index).padStart(3, '0')}.bin`);
    putSnapshot(bucket, SNAP1, names);
    for (const name of names.slice(0, 20))
      await copies.preload(`objects/${name}`, bucket.objects.get(`${SNAP1}objects/${name}`)?.bytes ?? new Uint8Array());
    for (let index = 0; index < 1480; index++)
      await copies.preload(`objects/old-${String(index).padStart(4, '0')}.bin`, synthetic(8, index));
    return names;
  }
  const lacked = (names: string[]) => [
    ...names.slice(20).map((name) => `objects/${name}`),
    `${SNAP1}control-1.json`,
    `${SNAP1}manifest.json`,
  ];

  it('lists OBJECTS_PER_STEP pages a step, and a failed call is tried again from the page it stopped at', async () => {
    const names = await crowded();
    await runCopy(snapDeps(newest(SNAP1)), T0);
    copies.fault = { list: 1 };
    // The first listing step fails at its first page and is tried a minute later.
    expect(await runCopy(snapDeps(newest(SNAP1)), T0 + CONTINUE_MS)).toBe(T0 + CONTINUE_MS + RETRY_MS);
    expect(state()?.job?.listing).toMatchObject({ cursor: '', done: false, pages: 0 });
    let at = await runCopy(snapDeps(newest(SNAP1)), T0 + CONTINUE_MS + RETRY_MS);
    expect(lists()).toHaveLength(1 + OBJECTS_PER_STEP);
    expect(state()?.job?.listing).toMatchObject({ cursor: 'page:1000', done: false, pages: OBJECTS_PER_STEP });
    // The next step's first call fails: the cursor stays, and the step a minute later lists only the five pages left.
    copies.fault = { list: 1 };
    expect(await runCopy(snapDeps(newest(SNAP1)), at)).toBe(at + RETRY_MS);
    expect(state()?.job).toMatchObject({
      errors: 1,
      stat_first: false,
      listing: { cursor: 'page:1000', pages: OBJECTS_PER_STEP },
    });
    at = await runCopy(snapDeps(newest(SNAP1)), at + RETRY_MS);
    expect(state()?.job?.listing).toMatchObject({ cursor: '', done: true, pages: 15 });
    expect(creates()).toEqual([]);
    await driveSnap(newest(SNAP1), at);
    // 1,500 objects: 15 pages of LIST_PAGE, each read once, plus the two calls that failed; then only the ten the
    // namespace lacked are created.
    expect(1500 / LIST_PAGE).toBe(15);
    expect(lists()).toHaveLength(2 + 15);
    expect(creates()).toEqual(lacked(names));
    expect(state()).toMatchObject({ failed: null, copied: { prefix: SNAP1, objects: 32 } });
  });

  it('a continuation Storage no longer takes (CURSOR_INVALID) lists again from the first page', async () => {
    const names = await crowded();
    await runCopy(snapDeps(newest(SNAP1)), T0);
    const at = await runCopy(snapDeps(newest(SNAP1)), T0 + CONTINUE_MS);
    expect(state()?.job?.listing).toMatchObject({ cursor: 'page:1000', done: false });
    // An expired continuation, or one Dropbox reset: Storage answers CURSOR_INVALID (the fake, for a foreign one).
    const stored = state();
    if (stored?.job?.listing) stored.job.listing.cursor = 'expired';
    kv.put(COPY_KEY, stored);
    expect(await runCopy(snapDeps(newest(SNAP1)), at)).toBe(at + RETRY_MS);
    expect(state()?.job).toMatchObject({ errors: 1, listing: { cursor: '', done: false } });
    await driveSnap(newest(SNAP1), at + RETRY_MS);
    // Ten pages, the refused call, then all fifteen again.
    expect(lists()).toHaveLength(OBJECTS_PER_STEP + 1 + 15);
    expect(creates()).toEqual(lacked(names));
    expect(state()).toMatchObject({ failed: null, copied: { prefix: SNAP1, objects: 32 } });
  });

  it("a failed job's unfinished listing starts again from the first page when the job is tried again", async () => {
    const names = await crowded();
    await runCopy(snapDeps(newest(SNAP1)), T0);
    let at = await runCopy(snapDeps(newest(SNAP1)), T0 + CONTINUE_MS);
    copies.fault = { list: MAX_ERRORS };
    for (let errors = 0; errors < MAX_ERRORS; errors++) at = await runCopy(snapDeps(newest(SNAP1)), at);
    expect(state()).toMatchObject({
      job: null,
      failed: { code: 'storage_error', jobs: 1, listing: { cursor: 'page:1000', done: false } },
    });
    expect(lists()).toHaveLength(OBJECTS_PER_STEP + MAX_ERRORS);
    await driveSnap(newest(SNAP1), at);
    expect(lists()).toHaveLength(OBJECTS_PER_STEP + MAX_ERRORS + 15);
    expect(creates()).toEqual(lacked(names));
    expect(state()).toMatchObject({ failed: null, copied: { prefix: SNAP1 } });
  });

  it('an object file the namespace holds with another size is copy_conflict, never overwritten; a retry keeps the listing', async () => {
    putSnapshot(bucket, SNAP1, ['a.bin', 'b.bin']);
    await copies.preload('objects/b.bin', synthetic(5, 9));
    const now = await driveSnap(newest(SNAP1), T0);
    expect(state()).toMatchObject({
      job: null,
      copied: null,
      failed: { prefix: SNAP1, code: 'copy_conflict', jobs: 1, offset: 0 },
    });
    expect(creates()).toEqual([]);
    expect(copies.objects.get('objects/b.bin')?.bytes).toEqual(synthetic(5, 9));
    // A create refused after a complete listing: the next job for that backup goes on without listing again.
    bucket = new MemoryBucket();
    copies = new FakeBackupObjects();
    kv = new MemoryKv();
    putSnapshot(bucket, SNAP1, ['a.bin', 'b.bin']);
    copies.fault = { create: 1, reason: 'QUOTA_EXCEEDED' };
    const failed = await driveSnap(newest(SNAP1), now);
    expect(state()?.failed).toMatchObject({ code: 'quota_exceeded', offset: 0, listing: { done: true, pages: 1 } });
    await driveSnap(newest(SNAP1), failed + FAILED_RETRY_MS);
    expect(lists()).toHaveLength(1);
    expect(state()).toMatchObject({ failed: null, copied: { prefix: SNAP1 } });
    expect(creates().filter((key) => key === 'objects/a.bin')).toHaveLength(2);
  });

  it("a key or target outside Storage's keys is key_invalid", async () => {
    bucket.put(`${SNAP1}manifest.json`, JSON.stringify({ objects: [{ path: '../escape', bytes: 1 }], controls: [] }));
    bucket.put(`${SNAP1}../escape`, synthetic(1));
    await driveSnap(newest(SNAP1), T0);
    expect(state()?.failed?.code).toBe('key_invalid');
  });
});

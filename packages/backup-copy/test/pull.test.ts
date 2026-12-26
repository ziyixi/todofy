/**
 * The pull-back (src/pull.ts) over an in-memory bucket and BackupObjects namespace: a new account's empty bucket gets
 * the namespace's newest complete copy back, key for key and the manifest last, in bounded steps; an account that has
 * its buckets finds the copy present after one listing; the copy direction waits until the namespace is listed; while
 * Storage cannot serve it (not connected yet, restoring, failing) both wait and try again hourly, shown in the status;
 * content that does not match the copy's metadata ends the pull with a code, and the copies go on. Synthetic only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTINUE_MS,
  COPY_KEY,
  copyDue,
  copyFacts,
  copyOps,
  FAILED_RETRY_MS,
  MAX_ERRORS,
  MAX_FAILED_JOBS,
  OBJECTS_PER_STEP,
  PULL_KEY,
  pullDue,
  RETRY_MS,
  SOON_RETRY_MS,
  runCopy,
  type CopyDeps,
  type CopyState,
  type Newest,
  type PullState,
} from '../src/index.ts';
import { FakeBackupObjects, MemoryKv } from '../src/testing.ts';
import { MemoryBucket, putBackup, source } from './helpers.ts';

const T0 = Date.parse('2026-12-10T10:00:00Z');
const DAY = 86_400_000;
const OLD = 'backups/2026-12-01T100000Z/';
const OLDER = 'backups/2026-11-30T100000Z/';
const FRESH = 'backups/2026-12-10T100000Z/';

let bucket: MemoryBucket;
let copies: FakeBackupObjects;
let kv: MemoryKv;
beforeEach(() => {
  bucket = new MemoryBucket();
  copies = new FakeBackupObjects();
  kv = new MemoryKv();
});

const pulling = () => ({ ...source(bucket), pullRoot: 'backups/' });
const deps = (latest: Newest | null = null, overrides: Partial<CopyDeps> = {}): CopyDeps => ({
  kv,
  copies,
  source: pulling(),
  newest: latest,
  ...overrides,
});
const pull = () => kv.get<PullState>(PULL_KEY);
const copyState = () => kv.get<CopyState>(COPY_KEY);
const calls = (method: string) => copies.calls.filter((call) => call.method === method).map((call) => call.key);

/** Puts a backup into a scratch bucket and preloads its objects into the namespace, as earlier copies made them. */
async function copied(prefix: string, sizes: number[], seed = 1): Promise<void> {
  const scratch = new MemoryBucket();
  putBackup(scratch, prefix, sizes, [], seed);
  for (const [key, object] of scratch.objects) await copies.preload(key, object.bytes);
}

/** Runs the copy at each due time until the pull-back is done; answers the invocations and the last time. */
async function drive(latest: Newest | null = null, limit = 100): Promise<{ steps: number; now: number }> {
  let at = T0;
  for (let step = 0; step < limit; step++) {
    const due = await runCopy(deps(latest), at);
    if (pull()?.phase === 'done' && !copyState()?.job) return { steps: step + 1, now: at };
    if (due === Infinity) return { steps: step + 1, now: at };
    at = Math.max(due, at);
  }
  throw new Error('the pull-back did not end');
}

describe('pull-back', () => {
  it('puts the newest complete copy back into an empty bucket, the manifest last, in bounded steps', async () => {
    await copied(OLDER, [5, 6], 7);
    await copied(
      OLD,
      Array.from({ length: 23 }, (_, index) => 100 + index),
      3,
    );
    // An incomplete copy (no manifest) is never chosen.
    await copies.preload('backups/2026-12-02T100000Z/t/00001.ndjson.gz', new Uint8Array([1, 2, 3]));
    await drive();
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled', prefix: OLD, created: 24, existing: 0 });
    const expected = [...copies.objects.keys()].filter((key) => key.startsWith(OLD));
    expect([...bucket.objects.keys()].sort()).toEqual(expected.sort());
    for (const key of expected) expect(bucket.objects.get(key)?.bytes, key).toEqual(copies.objects.get(key)?.bytes);
    // The manifest is the last object written.
    expect([...bucket.objects.keys()].at(-1)).toBe(OLD + 'manifest.json');
    // Nothing of the older copy, and nothing is written into the namespace.
    expect([...bucket.objects.keys()].some((key) => key.startsWith(OLDER))).toBe(false);
    expect(calls('create')).toEqual([]);
    expect(pullDue(deps())).toBe(Infinity);
  });

  it("points the bucket's latest.json at the pulled copy after its manifest, never over one the bucket has", async () => {
    await copied(OLD, [10, 20]);
    const latest = () => ({ source: { ...pulling(), pullLatest: 'latest.json' } });
    let at = T0;
    for (let step = 0; step < 10 && pull()?.phase !== 'done'; step++)
      at = Math.max(await runCopy(deps(null, latest()), at), at);
    expect(pull()).toMatchObject({ outcome: 'pulled', prefix: OLD });
    expect([...bucket.objects.keys()].slice(-2)).toEqual([OLD + 'manifest.json', 'latest.json']);
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get('latest.json')?.bytes))).toEqual({ key: OLD });

    // A bucket that points at a backup of its own keeps its pointer.
    bucket = new MemoryBucket();
    kv = new MemoryKv();
    bucket.put('latest.json', JSON.stringify({ key: FRESH }));
    for (let step = 0; step < 10 && pull()?.phase !== 'done'; step++)
      at = Math.max(await runCopy(deps(null, latest()), at), at);
    expect(pull()).toMatchObject({ outcome: 'pulled', prefix: OLD });
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get('latest.json')?.bytes))).toEqual({ key: FRESH });
  });

  it('takes at most OBJECTS_PER_STEP objects a step', async () => {
    await copied(
      OLD,
      Array.from({ length: 23 }, () => 10),
    );
    const perStep: number[] = [];
    let at = T0;
    while (pull()?.phase !== 'done') {
      const before = bucket.objects.size;
      at = Math.max(await runCopy(deps(), at), at);
      perStep.push(bucket.objects.size - before);
    }
    expect(Math.max(...perStep)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
    expect(bucket.objects.size).toBe(24);
  });

  it('on an account that has its buckets, finds the copy present after one listing and reads no content', async () => {
    putBackup(bucket, OLD, [10, 20]);
    await copied(OLD, [10, 20]);
    const { steps } = await drive({ prefix: OLD, backup_at: T0 });
    expect(steps).toBeLessThanOrEqual(2);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'present', prefix: OLD, created: 0 });
    expect(calls('get')).toEqual([]);
    expect(calls('list')).toEqual(['backups/']);
  });

  it('ends `none` when the namespace holds no complete copy', async () => {
    await drive();
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'none', prefix: null });
    expect(bucket.objects.size).toBe(0);
  });

  it('holds the copy direction while it lists, so a fresh backup copied meanwhile is never the one it chooses', async () => {
    await copied(OLD, [10]);
    putBackup(bucket, FRESH, [4]);
    const fresh = { prefix: FRESH, backup_at: T0 };
    // The first call lists (one page) and finds OLD; no copy job has started before it.
    expect(copyDue(deps(fresh))).toBe(0);
    await runCopy(deps(fresh), T0);
    expect(copyState()?.job ?? null).toBeNull();
    expect(pull()).toMatchObject({ phase: 'pulling', prefix: OLD });
    await drive(fresh);
    expect(pull()).toMatchObject({ outcome: 'pulled', prefix: OLD });
    expect(bucket.objects.has(OLD + 'manifest.json')).toBe(true);
    // The fresh backup is copied as usual once the listing is over.
    expect(copyState()).toMatchObject({ copied: { prefix: FRESH } });
  });

  it('refuses content that does not match the copy and writes nothing of it', async () => {
    await copied(OLD, [10, 20]);
    const part = [...copies.objects.keys()].find((key) => key.endsWith('00001.ndjson.gz')) ?? '';
    const stored = copies.objects.get(part);
    if (stored === undefined) throw new Error('fixture');
    copies.objects.set(part, { ...stored, hash: 'f'.repeat(64) });
    let at = T0;
    let stepped = T0;
    for (let step = 0; step < 20 && pull()?.phase !== 'failed'; step++) {
      stepped = at;
      at = Math.max(await runCopy(deps(), at), at);
    }
    expect(pull()).toMatchObject({ phase: 'failed', outcome: 'part_mismatch', jobs: 1 });
    expect(bucket.objects.has(part)).toBe(false);
    expect(bucket.objects.has(OLD + 'manifest.json')).toBe(false);
    // Tried again FAILED_RETRY_MS later from where it stopped.
    expect(pullDue(deps())).toBe(stepped + FAILED_RETRY_MS);
  });

  it('takes the copy before one that stays damaged, and ends with the code once every copy is', async () => {
    const damage = (prefix: string) => {
      const part = [...copies.objects.keys()].find((key) => key.startsWith(prefix) && key.endsWith('00001.ndjson.gz'));
      copies.objects.delete(part ?? '');
    };
    await copied(OLDER, [5, 6], 7);
    await copied(OLD, [10, 20]);
    damage(OLD);
    const { now } = await drive();
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled', prefix: OLDER, older: [] });
    expect(now).toBeGreaterThan(T0 + (MAX_FAILED_JOBS - 1) * FAILED_RETRY_MS);
    expect(now).toBeLessThan(T0 + MAX_FAILED_JOBS * FAILED_RETRY_MS);
    expect(bucket.objects.has(OLDER + 'manifest.json')).toBe(true);
    expect(bucket.objects.has(OLD + 'manifest.json')).toBe(false);

    [bucket, kv] = [new MemoryBucket(), new MemoryKv()];
    damage(OLDER);
    await drive();
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'part_missing', prefix: OLDER });
    expect([...bucket.objects.keys()].filter((key) => key.endsWith('manifest.json'))).toEqual([]);
  });

  it('reads every listing page and fetches a part by its target into its original key', async () => {
    const part = OLD + 'part';
    const target = 'objects/shared-part';
    await copies.preload(target, new Uint8Array([8, 9]));
    await copies.preload(
      OLD + 'manifest.json',
      new TextEncoder().encode(JSON.stringify({ parts: [{ key: part, target, bytes: 2 }] })),
    );
    vi.spyOn(copies, 'list')
      .mockResolvedValueOnce({ objects: [], next_cursor: 'more' })
      .mockResolvedValueOnce({
        objects: [{ key: OLD + 'manifest.json' }],
        next_cursor: '',
      });
    await drive();
    expect(pull()).toMatchObject({ pages: 2, outcome: 'pulled' });
    expect(bucket.objects.get(part)?.bytes).toEqual(new Uint8Array([8, 9]));
    expect(bucket.objects.has(target)).toBe(false);
  });

  it.each([true, false])('refuses a part with the wrong size (already local: %s)', async (local) => {
    await copied(OLD, [10]);
    const part = OLD + 't/00001.ndjson.gz';
    if (local) bucket.put(part, new Uint8Array(11));
    else await copies.preload(part, new Uint8Array(11));
    await runCopy(deps(), T0);
    await runCopy(deps(), T0 + CONTINUE_MS);
    expect(pull()).toMatchObject({ outcome: local ? 'copy_conflict' : 'part_mismatch' });
    expect(bucket.objects.has(OLD + 'manifest.json')).toBe(false);
  });

  it('leaves the cursor at the part whose write rejected and retries before the manifest', async () => {
    await copied(OLD, [10, 20]);
    const part = OLD + 't/00001.ndjson.gz';
    await runCopy(deps(), T0);
    vi.spyOn(bucket.bucket, 'put').mockRejectedValueOnce(new Error('write failed'));
    await runCopy(deps(), T0 + CONTINUE_MS);
    expect(pull()).toMatchObject({ phase: 'pulling', offset: 0, errors: 1 });
    expect(bucket.objects.size).toBe(0);
    await drive();
    expect(calls('get').filter((key) => key === part)).toHaveLength(2);
    expect([...bucket.objects.keys()].at(-1)).toBe(OLD + 'manifest.json');
  });

  it('retries a failed read and goes on from the object it stopped at', async () => {
    await copied(OLD, [10, 20, 30]);
    await runCopy(deps(), T0);
    copies.fault = { get: 1 };
    const failed = await runCopy(deps(), T0 + CONTINUE_MS);
    expect(failed).toBe(T0 + CONTINUE_MS + RETRY_MS);
    expect(pull()).toMatchObject({ phase: 'pulling', errors: 1 });
    await drive();
    expect(pull()).toMatchObject({ outcome: 'pulled', created: 4 });
  });

  it.each([
    ['NOT_CONFIGURED', 'storage_not_connected'],
    ['RESTORE_RUNNING', 'storage_restoring'],
    ['CALLER_NOT_ALLOWED', 'caller_not_allowed'],
  ])('waits while Storage answers %s, one call a time and no copy meanwhile, then pulls', async (reason, code) => {
    await copied(OLD, [10, 20]);
    putBackup(bucket, FRESH, [4]);
    bucket.put('latest.json', JSON.stringify({ key: FRESH }));
    const fresh = deps({ prefix: FRESH, backup_at: T0 }, { source: { ...pulling(), pullLatest: 'latest.json' } });
    copies.fault = { refuse: reason };
    let at = T0;
    const firstDay = DAY / SOON_RETRY_MS;
    for (let tries = 0; tries < firstDay + 29 * 24; tries++) {
      const due = await runCopy(fresh, at);
      expect(due).toBe(at + (tries < firstDay ? SOON_RETRY_MS : FAILED_RETRY_MS));
      expect(copyDue(fresh)).toBe(due);
      at = due;
    }
    expect(at).toBe(T0 + 30 * DAY);
    expect(copies.calls).toHaveLength(firstDay + 29 * 24);
    expect(copyState()?.job ?? null).toBeNull();
    // The app's status says what it waits for.
    const facts = copyFacts(fresh);
    expect(facts).toMatchObject({ status: 'failed', code, copied_at: null });
    expect(copyOps(facts, T0, FAILED_RETRY_MS).signals).toEqual([
      { code: 'second_copy_failed', metrics: { [code]: 1 } },
    ]);

    // The owner connects Dropbox: the next step finds the old account's copy.
    copies.fault = {};
    for (let step = 0; step < 20 && at !== Infinity; step++) at = Math.max(await runCopy(fresh, at), at);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled', prefix: OLD, jobs: 0 });
    expect(bucket.objects.has(OLD + 'manifest.json')).toBe(true);
    // The backup made here meanwhile stays the bucket's newest, and is copied after the listing.
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get('latest.json')?.bytes))).toEqual({ key: FRESH });
    expect(copyState()).toMatchObject({ copied: { prefix: FRESH } });
    expect(copyFacts(fresh)).toMatchObject({ status: 'ok', code: null });
  });

  it('a listing that keeps failing is tried again later from its first page, and the copies wait', async () => {
    await copied(OLD, [10]);
    putBackup(bucket, FRESH, [4]);
    const fresh = { prefix: FRESH, backup_at: T0 };
    copies.fault = { list: MAX_ERRORS };
    let at = T0;
    for (let step = 0; step < MAX_ERRORS; step++) at = await runCopy(deps(fresh), at);
    expect(at).toBe(T0 + (MAX_ERRORS - 1) * RETRY_MS + SOON_RETRY_MS);
    expect(pull()).toMatchObject({ phase: 'listing', outcome: 'list_failed', cursor: '', errors: 0 });
    expect(copyFacts(deps(fresh))).toMatchObject({ status: 'failed', code: 'list_failed' });
    expect(calls('create')).toEqual([]);
    for (let step = 0; step < 20 && at !== Infinity; step++) at = Math.max(await runCopy(deps(fresh), at), at);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled', prefix: OLD });
    expect(copyState()).toMatchObject({ copied: { prefix: FRESH } });
  });

  it('counts a bucket that keeps failing its check after a listing that succeeds, and tries again later', async () => {
    await copied(OLD, [10]);
    putBackup(bucket, FRESH, [4]);
    const head = bucket.head.bind(bucket);
    let failures = 0;
    bucket.head = (key: string) => {
      if (key === OLD + 'manifest.json' && failures < MAX_ERRORS) {
        failures += 1;
        return Promise.reject(new TypeError('synthetic'));
      }
      return head(key);
    };
    const fresh = { prefix: FRESH, backup_at: T0 };
    let at = T0;
    for (let step = 0; step < MAX_ERRORS; step++) at = await runCopy(deps(fresh), at);
    expect(failures).toBe(MAX_ERRORS);
    expect(pull()).toMatchObject({ phase: 'listing', outcome: 'list_failed', pages: 1, prefix: OLD });
    for (let step = 0; step < 20 && at !== Infinity; step++) at = Math.max(await runCopy(deps(fresh), at), at);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled', prefix: OLD });
    expect(copyState()).toMatchObject({ copied: { prefix: FRESH } });
  });

  it('a pull that loses Storage part way waits without counting it, and goes on from where it stopped', async () => {
    await copied(
      OLD,
      Array.from({ length: 13 }, () => 10),
    );
    let at = await runCopy(deps(), T0);
    at = await runCopy(deps(), at);
    expect(pull()).toMatchObject({ phase: 'pulling', offset: OBJECTS_PER_STEP });
    copies.fault = { refuse: 'NOT_CONFIGURED' };
    for (let tries = 0; tries < 2 * MAX_FAILED_JOBS; tries++) {
      const due = await runCopy(deps(), at);
      expect(due).toBe(at + SOON_RETRY_MS);
      expect(copyFacts(deps())).toMatchObject({ status: 'failed', code: 'storage_not_connected' });
      at = due;
    }
    copies.fault = {};
    for (let step = 0; step < 5 && at !== Infinity; step++) at = Math.max(await runCopy(deps(), at), at);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled', jobs: 0, created: 14 });
    expect(copyFacts(deps())).toMatchObject({ code: null });
  });

  it("starts over when the app's retention deleted what a waiting pull had put back", async () => {
    await copied(
      OLD,
      Array.from({ length: 13 }, () => 10),
    );
    let at = await runCopy(deps(), T0);
    at = await runCopy(deps(), at);
    expect(pull()).toMatchObject({ phase: 'pulling', offset: OBJECTS_PER_STEP });
    // A daily backup completes in between: its retention deletes every older prefix without a manifest.
    for (const key of [...bucket.objects.keys()]) if (key.startsWith(OLD)) bucket.objects.delete(key);
    for (let step = 0; step < 5 && at !== Infinity; step++) at = Math.max(await runCopy(deps(), at), at);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'pulled' });
    expect([...bucket.objects.keys()].filter((key) => key.startsWith(OLD))).toHaveLength(14);
  });

  it('a request Storage calls invalid ends the check, and the copies go on', async () => {
    putBackup(bucket, FRESH, [4]);
    const fresh = { prefix: FRESH, backup_at: T0 };
    copies.fault = { refuse: 'BAD_REQUEST' };
    await runCopy(deps(fresh), T0);
    expect(pull()).toMatchObject({ phase: 'done', outcome: 'bad_request' });
    copies.fault = {};
    await drive(fresh);
    expect(copyState()).toMatchObject({ copied: { prefix: FRESH } });
  });

  it('does nothing without a pull root or a binding that reads back', async () => {
    await copied(OLD, [10]);
    await runCopy({ kv, copies, source: source(bucket), newest: null }, T0);
    expect(kv.values.has(PULL_KEY)).toBe(false);
    const writeOnly = {
      create: copies.create.bind(copies),
      stat: copies.stat.bind(copies),
      list: copies.list.bind(copies),
    };
    await runCopy({ kv, copies: writeOnly, source: pulling(), newest: null }, T0);
    expect(kv.values.has(PULL_KEY)).toBe(false);
    expect(bucket.objects.size).toBe(0);
  });

  it('takes no step while held', async () => {
    await copied(OLD, [10]);
    expect(await runCopy(deps(), T0, true)).toBe(Infinity);
    expect(copyDue(deps(), true)).toBe(Infinity);
    expect(kv.values.has(PULL_KEY)).toBe(false);
  });
});

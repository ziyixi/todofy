/**
 * The way back of Storage's own backup (src/own-backup.ts), on node:sqlite, a bucket in memory and an in-memory
 * namespace: an empty store waits for Dropbox, takes the newest copy back and restores it around the connection; a new
 * installation opens at once; a damaged copy is passed over; nothing opens a store whose copy could not be read.
 * Synthetic rows only.
 */
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { FAILED_RETRY_MS, MAX_FAILED_JOBS } from '@ziyixi/backup-copy';
import { RESTORE_AGAIN_MS } from '@ziyixi/backup-kit/store';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST, MANIFEST } from '../src/backup.ts';
import { LOOK_RETRY_MS, ownBackup, type OwnBackup } from '../src/own-backup.ts';
import { MemoryBucket, closeStores, dump, json, seed, stateStore, type StateStore } from './backup-fixture.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SLOT = Date.parse('2026-11-28T06:13:00Z');
const FIRST = 'backups/2026-11-28T061300Z/';
const SECOND = 'backups/2026-11-29T061300Z/';
afterEach(closeStores);

interface Account {
  readonly store: StateStore;
  readonly bucket: MemoryBucket;
  readonly own: OwnBackup;
}

function account(copies: FakeBackupObjects | undefined): Account {
  const store = stateStore();
  const bucket = new MemoryBucket();
  const connected = () => store.store.connection() !== null;
  return { store, bucket, own: ownBackup(store.storage, { bucket: bucket.bucket, copies, connected }) };
}

/** Takes every step due until `until`, as the Alarm does; answers when it stopped. */
async function live({ own }: Account, from: number, until: number, done: () => boolean = () => false): Promise<number> {
  let now = from;
  for (let steps = 0; steps < 500 && !done(); steps++) {
    now = Math.max(now, own.due(now));
    if (now > until) return until;
    now = (await own.step(now)) ?? now + 1;
  }
  return now;
}

function connect({ store }: Account, now: number): void {
  store.store.set('app_key', 'syntheticappkey');
  store.store.set('connection', {
    appKey: 'syntheticappkey',
    refreshToken: 'synthetic',
    generation: String(now),
    connectTime: now,
  });
}

/** An account that lived two days: both backups copied, a row of the second one apart. */
async function lost(copies: FakeBackupObjects): Promise<Account> {
  const old = account(copies);
  seed(old.store, 50);
  connect(old, SLOT);
  await live(old, SLOT, SLOT + HOUR);
  old.store.quota.setTier('later', 'a');
  await live(old, SLOT + HOUR, SLOT + DAY + HOUR);
  expect([...copies.objects.keys()].filter((key) => key.endsWith(MANIFEST))).toEqual([
    FIRST + MANIFEST,
    SECOND + MANIFEST,
  ]);
  return old;
}

describe('an empty store', () => {
  it('waits for Dropbox, then restores the newest copy around the connection and backs itself up', async () => {
    const copies = new FakeBackupObjects();
    const old = await lost(copies);
    const now = SLOT + 2 * DAY;
    const next = account(copies);
    const asked = copies.calls.length;
    expect(await live(next, now, now + 10 * DAY)).toBe(now + 10 * DAY);
    expect(next.own.due(now)).toBe(Infinity);
    expect(next.own.standing()).toBe('unconnected');
    expect(copies.calls).toHaveLength(asked);

    const at = now + 10 * DAY;
    connect(next, at);
    await next.own.connected(at);
    expect(next.own.standing()).toBe('restoring');
    await live(next, at, at + HOUR, () => next.own.standing() === 'open');
    expect(next.own.standing()).toBe('open');
    expect(next.own.status(at)).toMatchObject({ restore: { backup: SECOND, state: 'succeeded' } });
    const rows = ({ store }: Account) => ({ ...dump(store.database), metadata: [] });
    const expected = dump(old.store.database);
    for (const row of expected.clients ?? []) {
      row[4] = 'disabled:' + String(row[0]);
      row[6] = 1;
    }
    expect(rows(next)).toEqual({ ...expected, metadata: [] });
    expect(next.store.store.activeDigests()).toHaveLength(0);
    expect(next.store.store.get('pending')).toBeNull();
    expect(next.store.quota.limit()).toBe(old.store.quota.limit());
    expect(next.store.store.connection()).toMatchObject({ generation: String(at) });
    // The day's backup follows at once, then its copy.
    await live(next, at + HOUR, at + 2 * HOUR);
    expect(json<{ key: string }>(next.bucket, LATEST).key > SECOND).toBe(true);
    expect(next.own.status(at + 2 * HOUR)).toMatchObject({ second_copy: { state: 'succeeded' } });
    expect(copies.objects.has(json<{ key: string }>(next.bucket, LATEST).key + MANIFEST)).toBe(true);
  });

  it('opens a new installation in the call that connected it, and looks again when another Dropbox is connected', async () => {
    const copies = new FakeBackupObjects();
    const next = account(copies);
    connect(next, SLOT);
    await next.own.connected(SLOT);
    expect(next.own.standing()).toBe('open');
    // It was the wrong Dropbox, and nothing was written since: the right one holds copies.
    const right = new FakeBackupObjects();
    await lost(right);
    for (const [key, { bytes }] of right.objects) await copies.preload(key, bytes);
    connect(next, SLOT + 5 * DAY);
    await next.own.connected(SLOT + 5 * DAY);
    expect(next.own.standing()).toBe('restoring');
    await live(next, SLOT + 5 * DAY, SLOT + 6 * DAY, () => next.own.standing() === 'open');
    expect(next.own.status(SLOT)).toMatchObject({ restore: { backup: SECOND, state: 'succeeded' } });
    // A store with rows only gets a new connection.
    await next.own.connected(SLOT + 6 * DAY);
    expect(next.own.standing()).toBe('open');
  });

  it('requires the owner to select an R2 backup and never adopts a historical local key automatically', async () => {
    const old = await lost(new FakeBackupObjects());
    const next = account(new FakeBackupObjects());
    for (const [key, object] of old.bucket.objects) next.bucket.objects.set(key, object);
    await live(next, SLOT + 2 * DAY, SLOT + 3 * DAY);
    expect(next.own.standing()).toBe('unconnected');
    expect(next.store.store.activeDigests()).toHaveLength(0);
    expect(await next.own.start(SECOND, SLOT + 3 * DAY)).toEqual({ ok: true });
    await live(next, SLOT + 3 * DAY, SLOT + 4 * DAY, () => next.own.standing() === 'open');
    expect(next.own.status(SLOT)).toMatchObject({ restore: { backup: SECOND, state: 'succeeded' } });
    expect(next.store.store.activeDigests().length).toBe(old.store.store.activeDigests().length);

    const alone = account(undefined);
    await alone.own.step(SLOT);
    expect(alone.own.standing()).toBe('open');
  });
});

it("lets the restore drill's scratch start again with the tables it loaded, as after a restart in the middle", () => {
  const { store, bucket } = account(new FakeBackupObjects());
  store.storage.sql.exec('CREATE TABLE drill_t0 (c0, c1)');
  const again = ownBackup(store.storage, {
    bucket: bucket.bucket,
    copies: new FakeBackupObjects(),
    connected: () => false,
  });
  expect(again.standing()).toBe('open');
});

describe('a look that fails', () => {
  it('stays shut however long Dropbox does not answer, and goes on when it does', async () => {
    const copies = new FakeBackupObjects();
    await lost(copies);
    copies.fault = { refuse: 'UNAVAILABLE' };
    const next = account(copies);
    const now = SLOT + 2 * DAY;
    connect(next, now);
    await next.own.connected(now);
    await live(next, now, now + 3 * DAY);
    expect(next.own.standing()).toBe('stuck');
    expect(next.own.status(now + 3 * DAY)).toMatchObject({
      second_copy: { state: 'failed', error_code: 'list_failed' },
    });
    copies.fault = {};
    await live(next, now + 3 * DAY, now + 4 * DAY, () => next.own.standing() === 'open');
    expect(next.own.status(now)).toMatchObject({ restore: { backup: SECOND, state: 'succeeded' } });
  });

  it('passes over a damaged copy for the one before it, and never opens when every copy is damaged', async () => {
    const copies = new FakeBackupObjects();
    await lost(copies);
    /** Takes a file out of a copy, as a hand in Dropbox would; answers what puts it back. */
    const damage = (prefix: string) => {
      const [key, object] = [...copies.objects].find(([name]) => name.startsWith(prefix + 'tables/')) ?? [];
      if (key === undefined || object === undefined) throw new Error('no part');
      copies.objects.delete(key);
      return () => copies.objects.set(key, object);
    };
    const repair = damage(SECOND);
    const now = SLOT + 2 * DAY;
    const next = account(copies);
    connect(next, now);
    await next.own.connected(now);
    const opened = await live(next, now, now + DAY, () => next.own.standing() === 'open');
    expect(opened - now).toBeGreaterThanOrEqual((MAX_FAILED_JOBS - 1) * FAILED_RETRY_MS);
    expect(next.own.status(now)).toMatchObject({ restore: { backup: FIRST, state: 'succeeded' } });

    damage(FIRST);
    const second = account(copies);
    connect(second, now);
    await second.own.connected(now);
    await live(second, now, now + 5 * DAY);
    expect(second.own.standing()).toBe('stuck');
    expect(second.own.report(now + 5 * DAY).copy).toMatchObject({ status: 'failed', code: 'part_missing' });
    expect(second.bucket.objects.has(LATEST)).toBe(false);
    // The file is back (Dropbox keeps deleted ones): a later look finds the copy whole.
    repair();
    await live(second, now + 5 * DAY, now + 7 * DAY, () => second.own.standing() === 'open');
    expect(second.own.status(now)).toMatchObject({ restore: { backup: SECOND, state: 'succeeded' } });
  });

  it('tries a failed restore again by itself an hour later', async () => {
    const copies = new FakeBackupObjects();
    await lost(copies);
    const next = account(copies);
    const now = SLOT + 2 * DAY;
    connect(next, now);
    await next.own.connected(now);
    const pulled = await live(next, now, now + HOUR, () => next.own.status(now).restore !== undefined);
    next.bucket.fail('get', 3);
    const failed = await live(next, pulled, pulled + HOUR, () => next.own.status(now).restore?.state === 'failed');
    expect(next.own.standing()).toBe('restoring');
    expect(next.own.due(failed)).toBeGreaterThan(failed + RESTORE_AGAIN_MS - 1000);
    await live(next, failed, failed + 2 * HOUR, () => next.own.standing() === 'open');
    expect(next.own.standing()).toBe('open');
  });

  it('never adopts an unredacted legacy snapshot and leaves active local authorizations untouched', async () => {
    const copies = new FakeBackupObjects();
    const old = await lost(copies);
    const next = account(copies);
    for (const [key, object] of old.bucket.objects) next.bucket.objects.set(key, object);
    connect(next, SLOT + 3 * DAY);
    await next.own.connected(SLOT + 3 * DAY);
    expect(next.own.standing()).toBe('stuck');
    expect(next.own.due(SLOT + 3 * DAY)).toBe(SLOT + 3 * DAY + LOOK_RETRY_MS);
    expect(next.store.store.activeDigests()).toHaveLength(0);
    const existing = account(copies);
    seed(existing.store, 4);
    const active = existing.store.store.activeDigests();
    connect(existing, SLOT + 4 * DAY);
    await existing.own.connected(SLOT + 4 * DAY);
    expect(existing.own.standing()).toBe('open');
    expect(existing.store.store.activeDigests()).toEqual(active);
    expect(await existing.own.start(SECOND, SLOT + 4 * DAY)).toEqual({ ok: false, code: 'store_not_empty' });
  });
});

/**
 * The backup of a store that restores itself (src/store.ts), over days of its own clock: a new store with and without a
 * backup to come back from, what it answers meanwhile, and what the owner sees. The restore's own steps have their tests
 * in restore.test.ts. Synthetic values only.
 */
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { expect, it, vi } from 'vitest';
import {
  BACKUP_STALE_MS,
  EVIDENCE_ROOT,
  LATEST,
  MANIFEST,
  RESTORE_KEY,
  RESTORE_RETRY_MS,
  sqlBackup,
  sqlRestore,
} from '../src/index.ts';
import {
  EXPECT_MS,
  PULL_PATIENCE_MS,
  RESTORE_AGAIN_MS,
  SETTLED_KEY,
  storeHost,
  storeReport,
  type StoreHost,
} from '../src/store.ts';
import { Bucket, clock, NOW, objectStorage, PREFIX } from './helpers.ts';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

const DAY = 86_400_000;
const FILE = `${EVIDENCE_ROOT}pages/1`;
const job = sqlBackup({
  format: 'sample-backup-v1',
  schemaVersion: 1,
  clock,
  excludedTables: ['passing'],
  excluded: {},
  order: 'key',
  evidence: () => [
    { key: FILE, rows: 0, bytes: 3, sha256: '7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed' },
  ],
});

/** One object with its bindings; another `store` on the same ones is the object after it lost its data. */
function store({ bucket = new Bucket(), copies = new FakeBackupObjects(), rows = [] as string[] } = {}) {
  const { db, storage, values } = objectStorage(`
    CREATE TABLE notes(id TEXT PRIMARY KEY, note TEXT);
    CREATE TABLE passing(id TEXT PRIMARY KEY);
  `);
  const write = (id: string) => db.prepare('INSERT INTO notes VALUES (?, ?)').run(id, `note ${id}`);
  for (const id of rows) write(id);
  const restore = sqlRestore(job);
  const host = storeHost(storage, { job, restore, bucket: bucket.bucket, copies });
  const notes = () =>
    db
      .prepare('SELECT id FROM notes ORDER BY id')
      .all()
      .map((row) => row.id);
  return { bucket, copies, db, host, notes, values, write, restore };
}
type Store = ReturnType<typeof store>;

/** The object's Alarm from `now` on until `ready`, or until nothing is due that day; answers the last step's time. */
async function run(host: StoreHost, now: number, ready = () => false): Promise<number> {
  for (let steps = 0; steps < 200; steps++) {
    await host.step(now);
    const due = host.due(now);
    if (ready() || due > now + 2 * RESTORE_AGAIN_MS) return now;
    now = Math.max(due, now);
  }
  throw new Error('The store does not come to rest');
}

/** A store that wrote and copied its first backup. */
async function backedUp() {
  const old = store({ rows: ['a', 'b'] });
  await old.bucket.bucket.put(FILE, new TextEncoder().encode('one'));
  const done = await run(old.host, NOW);
  return { ...old, done };
}

it('takes a store with rows as it is, and copies the files its rows name', async () => {
  const { bucket, copies, host, done } = await backedUp();
  expect(host.settling()).toBe(false);
  expect(bucket.objects.has(PREFIX + MANIFEST)).toBe(true);
  expect(copies.objects.has(FILE)).toBe(true);
  expect(host.due(done)).toBe(NOW + DAY);
  expect(host.status(done)).toMatchObject({ state: 'succeeded', second_copy: { state: 'succeeded' } });
  expect(host.status(done)).not.toHaveProperty('restore');
  expect(host.status(done + BACKUP_STALE_MS + 1).second_copy).toMatchObject({ stale: true });
  expect(storeReport(host.report(), done).signals).toEqual([]);
});

it('settles a new store without any backup, and starts nothing before that', async () => {
  const { host } = store();
  expect(host.settling()).toBe(true);
  // Nothing is wrong with it, so nobody hears of it.
  expect(host.report().restoring).toBe(false);
  const settled = await run(host, NOW, () => !host.settling());
  expect(host.settling()).toBe(false);
  // Its day is over: the first rows, whenever they come, are backed up with the next one.
  expect(host.due(settled)).toBe(NOW + DAY);
  expect(host.report()).toMatchObject({ restoring: false, backup: { status: 'never' } });
});

it('restores a store that lost its data from its bucket', async () => {
  const old = await backedUp();
  const { host, notes } = store(old);
  const running = await run(host, NOW + DAY, () => host.report().restoring);
  expect(host.settling()).toBe(true);
  expect(storeReport(host.report(), running).signals.map(({ code }) => code)).toContain('maintenance_mode');
  const done = await run(host, running, () => !host.settling());
  expect(notes()).toEqual(['a', 'b']);
  expect(host.report().restoring).toBe(false);
  expect(host.status(done).restore).toMatchObject({ backup: PREFIX, state: 'succeeded' });
});

it('fetches the second copy first when the bucket is empty too', async () => {
  const old = await backedUp();
  const { bucket, host, notes } = store({ copies: old.copies });
  await run(host, NOW + DAY, () => !host.settling());
  expect(notes()).toEqual(['a', 'b']);
  expect(bucket.objects.has(FILE)).toBe(true);
});

/** A new account's store while Storage refuses with `reason`; answers when it serves all the same. */
async function away(copies: FakeBackupObjects, reason = 'NOT_CONFIGURED'): Promise<Store & { opened: number }> {
  copies.fault = { refuse: reason };
  const fresh = store({ copies });
  return { ...fresh, opened: await run(fresh.host, NOW + DAY, () => !fresh.host.settling()) };
}
const maintenance = (host: StoreHost, now: number) =>
  storeReport(host.report(now), now).signals.filter(({ code }) => code === 'maintenance_mode');

it('waits an hour for a Storage that does not answer, and not at all for one that does not know the app', async () => {
  const { host: waiting, opened } = await away(new FakeBackupObjects(), 'UNAVAILABLE');
  expect(opened - NOW - DAY).toBeGreaterThanOrEqual(PULL_PATIENCE_MS);
  // A Storage that says nothing keeps nobody waiting any longer.
  expect(waiting.expecting(opened)).toBe(false);

  const stranger = new FakeBackupObjects();
  stranger.fault = { refuse: 'CALLER_NOT_ALLOWED' };
  const { host } = store({ copies: stranger });
  expect((await run(host, NOW, () => !host.settling())) - NOW).toBeLessThan(PULL_PATIENCE_MS);
});

it.each(['NOT_CONFIGURED', 'UNAVAILABLE'])(
  'still restores a copy that turns up after it opened, as long as it is empty (%s)',
  async (reason) => {
    const old = await backedUp();
    const { host, notes, opened } = await away(old.copies, reason);
    // Days later: Dropbox is connected.
    const later = opened + 3 * DAY;
    for (let now = opened; now < later; now = Math.max(host.due(now), now + 1)) await host.step(now);
    expect(host.settling()).toBe(false);
    expect(maintenance(host, later)).toEqual([]);
    old.copies.fault = {};
    const found = await run(host, later, () => host.settling());
    // Nothing may write to it from here on, and the status says why.
    expect(maintenance(host, found)).toMatchObject([{ metrics: {} }]);
    await run(host, found, () => !host.settling());
    expect(notes()).toEqual(['a', 'b']);
    expect(maintenance(host, later)).toEqual([]);
  },
);

it('is a new store for good once Storage says that there is no copy', async () => {
  const copies = new FakeBackupObjects();
  const { bucket, host, opened, write, notes } = await away(copies);
  await bucket.bucket.put(FILE, new TextEncoder().encode('one'));
  copies.fault = {};
  const settled = await run(host, opened, () => copies.calls.length > 0 && !host.settling() && !host.expecting(opened));
  write('first');
  expect(host.settling()).toBe(false);
  await run(host, settled + DAY);
  expect(notes()).toEqual(['first']);
  expect(host.status(settled + DAY)).toMatchObject({ state: 'succeeded', second_copy: { state: 'succeeded' } });
  expect(host.report(settled + DAY).unrestored).toBeNull();
});

it('asks for patience with a Storage that is not ready yet, for a week', async () => {
  const { host, opened, write } = await away(new FakeBackupObjects());
  expect([opened, NOW + DAY + EXPECT_MS - 1].map((now) => host.expecting(now))).toEqual([true, true]);
  expect(host.expecting(NOW + DAY + EXPECT_MS)).toBe(false);
  // With rows of its own there is nothing to keep free any more.
  write('first');
  expect(host.expecting(opened)).toBe(false);
});

/** A store that took rows before Dropbox was connected, and the time when the older copy was there. */
async function late(): Promise<Store & { now: number }> {
  const old = await backedUp();
  const fresh = await away(old.copies);
  fresh.write('new');
  fresh.db.prepare("INSERT INTO passing VALUES ('of the new rows')").run();
  old.copies.fault = {};
  const now = await run(fresh.host, fresh.opened, () => fresh.bucket.objects.has(PREFIX + MANIFEST));
  return { ...fresh, now };
}

it('says that an older backup waits when rows came before it, and leaves both as they are', async () => {
  const { host, notes, now } = await late();
  expect(host.settling()).toBe(false);
  expect(maintenance(host, now)).toMatchObject([{ metrics: { store_not_empty: 1 } }]);
  expect(host.report(now).restoring).toBe(false);
  expect(host.status(now).restore).toMatchObject({ backup: PREFIX, state: 'failed', error_code: 'store_not_empty' });
  const rested = await run(host, now + DAY);
  expect(notes()).toEqual(['new']);
  expect(maintenance(host, rested)).toHaveLength(1);
  // The bucket keeps it for 30 days.
  expect(maintenance(host, rested + 31 * DAY)).toEqual([]);
});

it('puts the older backup in the place of the new rows when the owner names it, after a backup of those', async () => {
  const { bucket, db, host, notes, now } = await late();
  await expect(host.start('', now)).resolves.toMatchObject({ ok: false, code: 'store_not_empty' });
  await expect(host.start(PREFIX, now)).resolves.toEqual({ ok: true });
  expect(host.settling()).toBe(true);
  expect(host.status(now).restore).toMatchObject({ backup: PREFIX, state: 'running' });
  await expect(host.start(PREFIX, now)).resolves.toEqual({ ok: true });
  await expect(host.start('backups/2026-01-01T000000Z/', now)).resolves.toMatchObject({ code: 'restore_running' });
  const done = await run(host, now, () => !host.settling());
  expect(notes()).toEqual(['a', 'b']);
  expect(db.prepare('SELECT * FROM passing').all()).toEqual([]);
  expect(maintenance(host, done)).toEqual([]);
  expect(host.status(done).restore).toMatchObject({ backup: PREFIX, state: 'succeeded' });
  // The rows that made room are in a backup of their own.
  const others = [...bucket.objects.keys()].filter((key) => key.endsWith(MANIFEST) && key !== PREFIX + MANIFEST);
  expect(others).toHaveLength(1);
});

it('keeps the new rows when the older backup cannot be read after all', async () => {
  const { bucket, host, notes, now } = await late();
  await bucket.bucket.put(PREFIX + MANIFEST, '{}');
  await host.start(PREFIX, now);
  const done = await run(host, now, () => !host.settling());
  expect(notes()).toEqual(['new']);
  expect(maintenance(host, done)).toHaveLength(1);
});

it('says so when the copy that was there could not be fetched', async () => {
  const old = await backedUp();
  const part = [...old.copies.objects.keys()].find((key) => key.startsWith(PREFIX) && key.endsWith('.gz')) ?? '';
  old.copies.objects.delete(part);
  const { host } = store({ copies: old.copies });
  const opened = await run(host, NOW + DAY, () => !host.settling());
  expect(maintenance(host, opened)).toMatchObject([{ metrics: { part_missing: 1 } }]);
  expect(host.status(opened).restore).toMatchObject({ backup: PREFIX, state: 'failed', error_code: 'part_missing' });
});

it('never starts over empty while latest.json is broken: the bucket held a backup once', async () => {
  const old = await backedUp();
  const { host, values } = store(old);
  await old.bucket.bucket.put(LATEST, '{"key"');
  const refused = await run(host, NOW + DAY, () => values.has(SETTLED_KEY));
  expect(host.settling()).toBe(true);
  expect(storeReport(host.report(), refused).signals.map(({ code }) => code)).toContain('maintenance_mode');
  expect(host.due(refused)).toBe(refused + RESTORE_AGAIN_MS);
});

it('never starts over empty while the manifest of the newest backup is gone', async () => {
  const old = await backedUp();
  const { host, notes, values } = store(old);
  const manifest = old.bucket.objects.get(PREFIX + MANIFEST);
  old.bucket.objects.delete(PREFIX + MANIFEST);
  old.copies.objects.clear();
  const refused = await run(host, NOW + DAY, () => values.has(SETTLED_KEY));
  expect(host.settling()).toBe(true);
  expect(storeReport(host.report(), refused).signals.map(({ code }) => code)).toContain('maintenance_mode');

  if (manifest === undefined) throw new Error('The backup has no manifest');
  await old.bucket.bucket.put(PREFIX + MANIFEST, manifest.data);
  await run(host, refused + RESTORE_AGAIN_MS, () => !host.settling());
  expect(notes()).toEqual(['a', 'b']);
});

it('tries a backup it cannot read, and a restore that failed, again an hour later', async () => {
  const old = await backedUp();
  const { host, notes, values, restore } = store(old);
  const manifest = old.bucket.objects.get(PREFIX + MANIFEST);
  await old.bucket.bucket.put(PREFIX + MANIFEST, '{}');
  expect(old.bucket.objects.has(LATEST)).toBe(true);
  const refused = await run(host, NOW + DAY, () => values.has(SETTLED_KEY));
  expect(host.settling()).toBe(true);
  expect(host.report().restoring).toBe(true);
  expect(host.due(refused)).toBe(refused + RESTORE_AGAIN_MS);

  if (manifest === undefined) throw new Error('The backup has no manifest');
  await old.bucket.bucket.put(PREFIX + MANIFEST, manifest.data);
  await run(host, refused + RESTORE_AGAIN_MS, () => values.has(RESTORE_KEY));
  const state = values.get(RESTORE_KEY) as object;
  const failed = refused + 2 * RESTORE_AGAIN_MS;
  values.set(RESTORE_KEY, { ...state, phase: 'failed', finished_at: failed, error_code: 'part_missing' });
  const retry = vi.spyOn(restore, 'startRestore');
  // The latest pointer can change while the original restore waits for its next attempt.
  await old.bucket.bucket.put(LATEST, JSON.stringify({ key: 'backups/2026-11-30T052300Z/' }));
  expect(host.due(failed)).toBe(failed + RESTORE_AGAIN_MS);
  await run(host, failed + RESTORE_AGAIN_MS, () => !host.settling());
  expect(retry.mock.calls[0]?.[2]).toBe(PREFIX);
  expect(notes()).toEqual(['a', 'b']);
});

it('waits half a minute before it repeats a step of the restore, so a bucket away for a minute ends nothing', async () => {
  const { bucket, copies } = await backedUp();
  const fresh = store({ bucket, copies });
  const running = () => fresh.values.get(RESTORE_KEY) !== undefined && fresh.host.settling();
  const started = await run(fresh.host, NOW + DAY, running);
  let now = started;
  const tries: number[] = [];
  while (running()) {
    bucket.away = now < started + 2 * RESTORE_RETRY_MS;
    tries.push(now - started);
    await fresh.host.step(now);
    now = Math.max(fresh.host.due(now), now + 1000);
  }
  expect(tries.slice(0, 3)).toEqual([0, RESTORE_RETRY_MS, 2 * RESTORE_RETRY_MS]);
  expect(fresh.notes()).toEqual(['a', 'b']);
});

it('restores the backup the owner names into an empty store only', async () => {
  const old = await backedUp();
  await expect(old.host.start(PREFIX, old.done)).resolves.toMatchObject({ ok: false, code: 'store_not_empty' });
  const { host } = store(old);
  await expect(host.start(PREFIX, old.done)).resolves.toMatchObject({ ok: true });
});

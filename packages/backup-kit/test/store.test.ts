/**
 * The backup of a store that restores itself (src/store.ts), over days of its own clock: a new store with and without a
 * backup to come back from, what it answers meanwhile, and what the owner sees. The restore's own steps have their tests
 * in restore.test.ts. Synthetic values only.
 */
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { expect, it, vi } from 'vitest';
import { EVIDENCE_ROOT, LATEST, MANIFEST, RESTORE_KEY, sqlBackup, sqlRestore } from '../src/index.ts';
import { PULL_PATIENCE_MS, RESTORE_AGAIN_MS, storeHost, storeReport, type StoreHost } from '../src/store.ts';
import { Bucket, clock, NOW, objectStorage, PREFIX } from './helpers.ts';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

const DAY = 86_400_000;
const FILE = `${EVIDENCE_ROOT}pages/1`;
const job = sqlBackup({
  format: 'sample-backup-v1',
  schemaVersion: 1,
  clock,
  excludedTables: [],
  excluded: {},
  order: 'key',
  evidence: () => [
    { key: FILE, rows: 0, bytes: 3, sha256: '7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed' },
  ],
});

/** One object with its bindings; another `store` on the same ones is the object after it lost its data. */
function store({ bucket = new Bucket(), copies = new FakeBackupObjects(), rows = [] as string[] } = {}) {
  const { db, storage, values } = objectStorage('CREATE TABLE notes(id TEXT PRIMARY KEY, note TEXT);');
  for (const id of rows) db.prepare('INSERT INTO notes VALUES (?, ?)').run(id, `note ${id}`);
  const host = storeHost(storage, { job, restore: sqlRestore(job), bucket: bucket.bucket, copies });
  const notes = () =>
    db
      .prepare('SELECT id FROM notes ORDER BY id')
      .all()
      .map((row) => row.id);
  return { bucket, copies, host, notes, values };
}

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

it('waits an hour for a Storage that does not answer, and not at all for one that does not know the app', async () => {
  const silent = new FakeBackupObjects();
  silent.fault = { refuse: 'UNAVAILABLE' };
  const waiting = store({ copies: silent }).host;
  const settled = await run(waiting, NOW, () => !waiting.settling());
  expect(settled - NOW).toBeGreaterThanOrEqual(PULL_PATIENCE_MS);

  const stranger = new FakeBackupObjects();
  stranger.fault = { refuse: 'CALLER_NOT_ALLOWED' };
  const { host } = store({ copies: stranger });
  expect((await run(host, NOW, () => !host.settling())) - NOW).toBeLessThan(PULL_PATIENCE_MS);
});

it('never starts over empty while latest.json is broken: the bucket held a backup once', async () => {
  const old = await backedUp();
  const { host } = store(old);
  await old.bucket.bucket.put(LATEST, '{"key"');
  const refused = await run(host, NOW + DAY, () => host.report().restoring);
  expect(host.settling()).toBe(true);
  expect(storeReport(host.report(), refused).signals.map(({ code }) => code)).toContain('maintenance_mode');
  expect(host.due(refused)).toBe(refused + RESTORE_AGAIN_MS);
});

it('tries a backup it cannot read, and a restore that failed, again an hour later', async () => {
  const old = await backedUp();
  const { host, notes, values } = store(old);
  const manifest = old.bucket.objects.get(PREFIX + MANIFEST);
  await old.bucket.bucket.put(PREFIX + MANIFEST, '{}');
  expect(old.bucket.objects.has(LATEST)).toBe(true);
  const refused = await run(host, NOW + DAY, () => host.report().restoring);
  expect(host.settling()).toBe(true);
  expect(host.due(refused)).toBe(refused + RESTORE_AGAIN_MS);

  if (manifest === undefined) throw new Error('The backup has no manifest');
  await old.bucket.bucket.put(PREFIX + MANIFEST, manifest.data);
  await run(host, refused + RESTORE_AGAIN_MS, () => values.has(RESTORE_KEY));
  const state = values.get(RESTORE_KEY) as object;
  const failed = refused + 2 * RESTORE_AGAIN_MS;
  values.set(RESTORE_KEY, { ...state, phase: 'failed', finished_at: failed, error_code: 'part_missing' });
  expect(host.due(failed)).toBe(failed + RESTORE_AGAIN_MS);
  await run(host, failed + RESTORE_AGAIN_MS, () => !host.settling());
  expect(notes()).toEqual(['a', 'b']);
});

it('restores the backup the owner names into an empty store only', async () => {
  const old = await backedUp();
  await expect(old.host.start(PREFIX, old.done)).resolves.toMatchObject({ ok: false, code: 'store_not_empty' });
  const { host } = store(old);
  await expect(host.start(PREFIX, old.done)).resolves.toMatchObject({ ok: true });
});

/**
 * The files an app's rows name (src/files.ts), over whole backups and restores: each is copied once, a lost one stops
 * nothing, the retention deletes what no kept backup names, a restore puts them back before the rows and a drill checks
 * every copy. Synthetic values only.
 */
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { expect, it, vi } from 'vitest';
import { copyFiles, filesRestore, restoreFiles } from '../src/files.ts';
import { backupHost } from '../src/host.ts';
import {
  BACKUP_CONTINUE_MS,
  BACKUP_KEEP,
  dropTables,
  EVIDENCE_ROOT,
  FILES_PER_STEP,
  type FileSection,
  MANIFEST,
  type RestoreState,
  restoreView,
  sqlBackup,
  type SqlBackupConfig,
  sqlRestore,
} from '../src/index.ts';
import { Bucket, clock, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

const DAY = 86_400_000;
const SCHEMA = 'CREATE TABLE pages (id INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT);';

const config = (files: Bucket | undefined): SqlBackupConfig => ({
  format: 'synthetic-files-v1',
  schemaVersion: 1,
  clock,
  excludedTables: [],
  excluded: { tables: [] },
  order: 'key',
  files: {
    bucket: files?.bucket,
    keys: (sql, after, limit) =>
      sql
        .exec<{ file: string }>('SELECT DISTINCT file FROM pages WHERE file > ? ORDER BY file LIMIT ?', after, limit)
        .toArray()
        .map(({ file }) => file),
  },
});

const name = (index: number) => `text/${String(index).padStart(4, '0')}`;
/** A store whose rows name `count` files, two of them the same one, and the app's bucket with all of them. */
function app(count: number) {
  const { storage, db } = objectStorage(SCHEMA);
  const files = new Bucket();
  for (let index = 0; index < count; index++) {
    db.prepare('INSERT INTO pages (file) VALUES (?)').run(name(index));
    void files.put(name(index), `page ${index}`, { httpMetadata: { contentType: 'text/plain' } });
  }
  db.prepare('INSERT INTO pages (file) VALUES (?)').run(name(0));
  const bucket = new Bucket();
  return { storage, db, files, bucket, backup: sqlBackup(config(files)) };
}
const manifestOf = (bucket: Bucket, prefix = PREFIX) =>
  JSON.parse(bucket.text(prefix + MANIFEST)) as { evidence: FileSection; tables: { sequence?: number }[] };
const copies = (bucket: Bucket) => [...bucket.objects.keys()].filter((key) => key.startsWith(EVIDENCE_ROOT));

async function restored(from: Bucket, files: Bucket | undefined, options = {}) {
  const target = objectStorage(SCHEMA);
  const restore = sqlRestore(sqlBackup(config(files)));
  const started = await restore.startRestore(target.storage, from.bucket, '', NOW, options);
  if (!started.ok) throw new Error(started.code);
  for (let next: number | null = NOW; next !== null;)
    next = await restore.restoreStep(target.storage, from.bucket, next);
  const state = restore.restoreState(target.storage) as RestoreState;
  return { ...target, state, view: restoreView(state, restore.restoreProgress(state)) };
}

it('copies every file the rows name once, in bounded steps after the rows, and lists them', async () => {
  const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { storage, files, bucket, backup } = app(FILES_PER_STEP + 5);
  await backup.runBackup(storage, bucket.bucket, NOW);
  expect(copies(bucket)).toEqual([]);
  await backup.runBackup(storage, bucket.bucket, NOW + BACKUP_CONTINUE_MS);
  expect(copies(bucket)).toHaveLength(FILES_PER_STEP);
  await runJob(backup, storage, bucket, NOW + 2 * BACKUP_CONTINUE_MS);
  expect(copies(bucket)).toHaveLength(FILES_PER_STEP + 5);
  const { evidence, tables } = manifestOf(bucket);
  expect(evidence).toMatchObject({ root: EVIDENCE_ROOT, missing: [] });
  expect(evidence.objects.map(({ key }) => key)).toEqual([...files.objects.keys()]);
  expect(evidence.objects[3]).toEqual({
    key: name(3),
    bytes: 6,
    sha256: bucket.objects.get(EVIDENCE_ROOT + name(3))?.meta?.customMetadata?.sha256,
  });
  expect(bucket.objects.get(EVIDENCE_ROOT + name(3))?.meta?.httpMetadata).toEqual({ contentType: 'text/plain' });
  // The table that records the copies is no backup's; a table read by key keeps its sequence.
  expect(tables).toHaveLength(1);
  expect(tables[0]?.sequence).toBe(FILES_PER_STEP + 6);
  expect(String(logged.mock.lastCall?.[0])).toContain('"evidence_objects":45,"evidence_missing":0');

  // The next day reads only the new file, and a bucket that lost its backups gets every copy again.
  files.gets.length = 0;
  storage.sql.exec("INSERT INTO pages (file) VALUES ('text/new')");
  await files.put('text/new', 'new');
  await runJob(backup, storage, bucket, NOW + DAY);
  expect(files.gets).toEqual(['text/new']);
  bucket.objects.clear();
  await runJob(backup, storage, bucket, NOW + 2 * DAY);
  expect(copies(bucket)).toHaveLength(FILES_PER_STEP + 6);
});

it('lists a lost file as missing, and copies the same one again after a failure', async () => {
  const { storage, files, bucket, backup } = app(3);
  files.objects.delete(name(1));
  await backup.runBackup(storage, bucket.bucket, NOW);
  files.failGets = 1;
  await backup.runBackup(storage, bucket.bucket, NOW + BACKUP_CONTINUE_MS);
  expect(copies(bucket)).toEqual([]);
  // A copy that could not be stored is not one: the retry stores it.
  bucket.failPuts = 1;
  await backup.runBackup(storage, bucket.bucket, NOW + BACKUP_CONTINUE_MS + 1);
  expect(copies(bucket)).toEqual([]);
  await runJob(backup, storage, bucket, NOW + BACKUP_CONTINUE_MS + 2);
  expect(copies(bucket)).toEqual([EVIDENCE_ROOT + name(0), EVIDENCE_ROOT + name(2)]);
  const { evidence } = manifestOf(bucket);
  expect(evidence.objects.map(({ key }) => key)).toEqual([name(0), name(2)]);
  expect(evidence.missing).toEqual([name(1)]);

  const unbound = new Bucket();
  await runJob(sqlBackup(config(undefined)), app(2).storage, unbound);
  expect(manifestOf(unbound).evidence).toEqual({ root: EVIDENCE_ROOT, objects: [], missing: [name(0), name(1)] });
});

it('does not record a copy before the bucket accepts it, even with an older backup present', async () => {
  const { files, storage, bucket } = app(1);
  const plan = config(files).files;
  if (!plan) throw new Error('missing file config');
  await bucket.put('latest.json', JSON.stringify({ key: PREFIX }));
  const cursor = { after: '', missing: [], done: false };
  bucket.failPuts = 1;
  await expect(copyFiles(plan, cursor, storage, bucket.bucket)).rejects.toThrow('synthetic R2 failure');
  expect(cursor.after).toBe('');
  await copyFiles(plan, cursor, storage, bucket.bucket);
  expect(copies(bucket)).toEqual([EVIDENCE_ROOT + name(0)]);
});

it('scans beyond a full page of known files and includes the new trailing file in the manifest', async () => {
  const { storage, bucket, files, backup, db } = app(1000);
  await runJob(backup, storage, bucket);
  db.prepare('INSERT INTO pages (file) VALUES (?)').run(name(1000));
  await files.put(name(1000), 'extra');
  files.gets.length = 0;
  await runJob(backup, storage, bucket, NOW + DAY);
  expect(files.gets).toEqual([name(1000)]);
  const newest = [...bucket.objects.keys()]
    .filter((key) => key.endsWith('/' + MANIFEST))
    .sort()
    .at(-1);
  expect(newest).toBeDefined();
  const { evidence } = manifestOf(bucket, newest?.slice(0, -MANIFEST.length));
  expect(evidence.objects.map((item) => item.key)).toEqual(Array.from({ length: 1001 }, (_, i) => name(i)));
});

it('checking present files does not spend the copy allowance', async () => {
  const { files, bucket, storage, backup } = app(FILES_PER_STEP + 1);
  await runJob(backup, storage, bucket);
  files.objects.delete(name(FILES_PER_STEP));
  const state = filesRestore();
  const plan = config(files).files;
  if (!plan) throw new Error('missing file config');
  await restoreFiles(plan, state, {
    sql: objectStorage(SCHEMA).storage.sql,
    bucket: bucket.bucket,
    drill: false,
    section: manifestOf(bucket).evidence,
  });
  expect(state).toMatchObject({ next: null, present: FILES_PER_STEP, restored: 1 });
});

it('names every file of several pages, and none it did not look at in silence', async () => {
  // More keys than one query reads; without a bucket each is missing, which needs no copy.
  const count = 1005;
  const { storage, bucket } = app(count);
  await runJob(sqlBackup(config(undefined)), storage, bucket);
  expect(manifestOf(bucket).evidence.missing).toEqual(Array.from({ length: count }, (_, index) => name(index)));

  // A row written while the job runs names a file before the ones it looked at: no backup without that file is good.
  const late = app(FILES_PER_STEP + 5);
  await late.backup.runBackup(late.storage, late.bucket.bucket, NOW);
  await late.backup.runBackup(late.storage, late.bucket.bucket, NOW + BACKUP_CONTINUE_MS);
  late.storage.sql.exec("INSERT INTO pages (file) VALUES ('a/late')");
  await runJob(late.backup, late.storage, late.bucket, NOW + 2 * BACKUP_CONTINUE_MS);
  const complete = [...late.bucket.objects.keys()].filter((key) => key.endsWith(`/${MANIFEST}`));
  for (const key of complete)
    expect(manifestOf(late.bucket, key.slice(0, -MANIFEST.length)).evidence.missing).toEqual(['a/late']);
  expect(late.backup.backupStatus(late.storage, late.bucket.bucket).facts).toMatchObject({ status: 'failed' });
});

it('deletes the copies no kept backup names after the retention, and copies one named again', async () => {
  const { storage, files, bucket, backup } = app(2);
  await runJob(backup, storage, bucket);
  storage.sql.exec('DELETE FROM pages WHERE file = ?', name(1));
  for (let day = 1; day < BACKUP_KEEP; day++) await runJob(backup, storage, bucket, NOW + day * DAY);
  expect(copies(bucket)).toHaveLength(2);
  await runJob(backup, storage, bucket, NOW + BACKUP_KEEP * DAY);
  expect(copies(bucket)).toEqual([EVIDENCE_ROOT + name(0)]);
  storage.sql.exec('INSERT INTO pages (file) VALUES (?)', name(1));
  files.gets.length = 0;
  await runJob(backup, storage, bucket, NOW + (BACKUP_KEEP + 1) * DAY);
  expect(files.gets).toEqual([name(1)]);
  expect(copies(bucket)).toHaveLength(2);
});

it('deletes no copy while it cannot say what every backup names, and records none it deleted', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { storage, files, bucket, backup } = app(2);
  storage.sql.exec('DELETE FROM pages WHERE file = ?', name(1));
  await runJob(backup, storage, bucket);
  // Only the second backup names the second file, and a listing answers one backup a page.
  storage.sql.exec('INSERT INTO pages (file) VALUES (?)', name(1));
  bucket.pageSize = 1;
  await runJob(backup, storage, bucket, NOW + DAY);
  expect(copies(bucket)).toHaveLength(2);
  bucket.pageSize = 1000;

  // The second backup's files cannot be read, and no other names its second one.
  const second = 'backups/2026-11-29T052300Z/';
  const good = bucket.text(second + MANIFEST);
  const manifest = manifestOf(bucket, second);
  await bucket.put(second + MANIFEST, JSON.stringify({ ...manifest, evidence: { root: EVIDENCE_ROOT } }));
  storage.sql.exec('DELETE FROM pages WHERE file = ?', name(1));
  await runJob(backup, storage, bucket, NOW + 2 * DAY);
  expect(copies(bucket)).toHaveLength(2);
  await bucket.put(second + MANIFEST, good);

  // The delete reaches R2 and its answer is lost: a later backup that names the file copies it again.
  const remove = bucket.delete.bind(bucket);
  vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
    await remove(keys);
    if (keys.includes(EVIDENCE_ROOT + name(1))) throw new Error('synthetic R2 failure');
  });
  for (let day = 3; day <= BACKUP_KEEP + 1; day++) await runJob(backup, storage, bucket, NOW + day * DAY);
  expect(copies(bucket)).toEqual([EVIDENCE_ROOT + name(0)]);
  storage.sql.exec('INSERT INTO pages (file) VALUES (?)', name(1));
  files.gets.length = 0;
  await runJob(backup, storage, bucket, NOW + (BACKUP_KEEP + 2) * DAY);
  expect(files.gets).toEqual([name(1)]);
  expect(copies(bucket)).toHaveLength(2);
});

it('puts the files back before the rows, counts what it found and what was lost, and never overwrites', async () => {
  const { storage, bucket, backup } = app(FILES_PER_STEP + 3);
  await runJob(backup, storage, bucket);
  const files = new Bucket();
  await files.put(name(0), 'page 0');
  await bucket.put(EVIDENCE_ROOT + name(1), 'page X');
  bucket.objects.delete(EVIDENCE_ROOT + name(2));
  await files.put(name(3), 'cut');
  const { db, state, view, storage: target } = await restored(bucket, files);
  expect(state).toMatchObject({ phase: 'done', files: { next: null } });
  expect(view).toMatchObject({
    state: 'succeeded',
    objects: { restored_count: FILES_PER_STEP, present_count: 1, missing_count: 1, mismatched_count: 1 },
  });
  expect(files.objects.size).toBe(FILES_PER_STEP + 1);
  expect(files.text(name(3))).toBe('page 3');
  expect(files.text(name(5))).toBe('page 5');
  expect(files.objects.get(name(5))?.meta?.httpMetadata).toEqual({ contentType: 'text/plain' });
  expect(db.prepare('SELECT count(*) AS n FROM pages').get()).toEqual({ n: FILES_PER_STEP + 4 });
  expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'pages'").get()).toEqual({ seq: FILES_PER_STEP + 4 });

  // The next backup trusts only the copies the restore checked: it reads the others' files again.
  files.gets.length = 0;
  await runJob(sqlBackup(config(files)), target, bucket, NOW + DAY);
  expect(files.gets).toEqual([name(0), name(1), name(2)]);
  expect(manifestOf(bucket, 'backups/2026-11-29T052300Z/').evidence.missing).toEqual([name(1), name(2)]);
});

it('drills every copy without writing one, and fails on a copy that is gone or changed', async () => {
  const { storage, bucket, backup } = app(3);
  await runJob(backup, storage, bucket);
  const files = new Bucket();
  const passed = await restored(bucket, files, { drill: true });
  expect(passed.state.phase).toBe('done');
  expect(passed.state.verification?.at(-1)).toEqual({ name: 'evidence', expected: 3, restored: 3, ok: true });
  expect(files.objects.size).toBe(0);
  // The scratch keeps empty tables only, and drops them before the next drill.
  expect(passed.db.prepare('SELECT count(*) AS n FROM backup_evidence').get()).toEqual({ n: 0 });
  dropTables(passed.storage.sql);
  expect(passed.db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()).toEqual([]);

  // The app still holds the file, which says nothing about its copy.
  bucket.objects.delete(EVIDENCE_ROOT + name(2));
  await files.put(name(2), 'page 2');
  const failed = await restored(bucket, files, { drill: true });
  expect(failed.state).toMatchObject({ phase: 'failed', error_code: 'verification_failed' });
  expect(failed.state.verification?.at(-1)).toEqual({ name: 'evidence', expected: 3, restored: 2, ok: false });
});

it('retries a step whose copy cannot be written, and refuses a section it cannot read', async () => {
  const { storage, bucket, backup } = app(2);
  await runJob(backup, storage, bucket);
  const files = new Bucket();
  files.failPuts = 1;
  expect((await restored(bucket, files)).state).toMatchObject({ phase: 'done', files: { restored: 2 } });
  expect((await restored(bucket, undefined)).state).toMatchObject({ phase: 'failed', error_code: 'storage_error' });

  const manifest = manifestOf(bucket);
  const [first] = manifest.evidence.objects;
  for (const evidence of [
    { ...manifest.evidence, root: 'elsewhere/' },
    { ...manifest.evidence, objects: [{ ...first, key: '../other' }] },
    { ...manifest.evidence, objects: [{ ...first, sha256: 'x' }] },
    { ...manifest.evidence, missing: null },
  ]) {
    await bucket.put(PREFIX + MANIFEST, JSON.stringify({ ...manifest, evidence }));
    await expect(restored(bucket, files)).rejects.toThrow('backup_unreadable');
  }
});

it('gives the second copy each file once', async () => {
  const { storage, files, bucket } = app(3);
  const second = new FakeBackupObjects();
  const host = backupHost(storage, { job: sqlBackup(config(files)), bucket: bucket.bucket, copies: second });
  const run = async (from: number) => {
    let now = from;
    while (host.due() < from + 3_600_000) {
      now = Math.max(host.due(), now);
      await host.step(now);
    }
  };
  await run(NOW);
  const created = () => second.calls.filter(({ method }) => method === 'create').map(({ key }) => key);
  expect(created().filter((key) => key.startsWith(EVIDENCE_ROOT))).toEqual(
    [0, 1, 2].map((index) => EVIDENCE_ROOT + name(index)),
  );
  expect(created().at(-1)).toBe(PREFIX + MANIFEST);
  await run(NOW + DAY);
  expect(created().filter((key) => key.startsWith(EVIDENCE_ROOT))).toHaveLength(3);
});

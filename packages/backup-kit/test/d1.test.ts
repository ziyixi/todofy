/**
 * The daily backup of a D1 database (src/d1.ts) over node:sqlite: what a page reads, the manifest, and a job that goes
 * on after a failure. The job itself (retries, retention, manual runs) is write.test.ts's; Links and Tasks run theirs on
 * real D1 and R2. Synthetic values only.
 */
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { d1Backup, BACKUP_ERROR_RETRY_MS, LATEST, MANIFEST, type AroundStep, type BackupPart } from '../src/index.ts';
import { Bucket, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

/** D1's prepare, bind, all and first over node:sqlite; `fail` rejects that many reads. */
function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO d1_migrations(name) VALUES ('0001_init.sql'), ('0002_notes.sql');
    CREATE TABLE links(key TEXT PRIMARY KEY, target TEXT, revision INTEGER) WITHOUT ROWID;
    CREATE TABLE revisions(key TEXT, revision INTEGER, note TEXT, PRIMARY KEY (key, revision)) WITHOUT ROWID;`);
  const control = { fail: 0, queries: 0 };
  const read = (query: string, values: unknown[]) => {
    control.queries += 1;
    if (control.fail > 0) {
      control.fail -= 1;
      return Promise.reject(new Error('synthetic D1 failure'));
    }
    return Promise.resolve({ results: db.prepare(query).all(...(values as never[])) });
  };
  const statement = (query: string, values: unknown[] = []) => ({
    bind: (...bound: unknown[]) => statement(query, bound),
    all: () => read(query, values),
    first: async () => (await read(query, values)).results[0] ?? null,
  });
  return { db, control, d1: { prepare: statement } as unknown as D1Database };
}

const backupOf = (d1: D1Database, around?: AroundStep) =>
  d1Backup(d1, {
    format: 'sample-backup-v1',
    section: 'sample',
    runMinute: 5 * 60 + 23,
    tables: [
      { name: 'links', columns: ['key', 'target', 'revision'], key: ['key'] },
      { name: 'revisions', columns: ['key', 'revision', 'note'], key: ['key', 'revision'] },
    ],
    changes: {
      field: 'change_mark',
      read: async (db) => (await db.prepare('SELECT count(*) AS n FROM revisions').first<{ n: number }>())?.n,
    },
    ...(around ? { around } : {}),
  });

interface Manifest {
  sample: { change_mark: object; tables: { name: string; rows: number; bytes: number; parts: BackupPart[] }[] };
}

it('reads every row once in key order, whatever the pages, and says what changed meanwhile', async () => {
  const { db, d1 } = database();
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  const insert = db.prepare('INSERT INTO revisions VALUES (?, ?, ?)');
  // More rows than a page, one row larger than a page's bytes, and text a JSON line must escape.
  for (let n = 0; n < 2500; n++) insert.run(`k${String(n % 50).padStart(2, '0')}`, n, `note ${String(n)} "汉字"\n`);
  insert.run('k07', 9999, 'x'.repeat(600_000));
  db.exec("INSERT INTO links VALUES ('a', 'https://example.com/a', 1), ('b', NULL, 2)");
  const backup = backupOf(d1);
  await backup.runBackup(storage, bucket.bucket, NOW);
  // An edit between the last page and the last step.
  insert.run('k99', 1, 'late');
  await runJob(backup, storage, bucket, NOW + 1000);

  expect(JSON.parse(bucket.text(LATEST))).toEqual({ key: PREFIX });
  const manifest = JSON.parse(bucket.text(PREFIX + MANIFEST)) as Manifest;
  expect(manifest).toMatchObject({ format: 'sample-backup-v1', started_at: '2026-11-28T05:23:00Z' });
  expect(manifest.sample).toMatchObject({ schema_version: '0002_notes.sql', change_mark: { start: 2501, end: 2502 } });
  expect(Object.keys(manifest.sample)).toEqual(['schema_version', 'change_mark', 'tables']);
  const [links, revisions] = manifest.sample.tables;
  expect(links).toMatchObject({ name: 'links', columns: ['key', 'target', 'revision'], key: ['key'], rows: 2 });
  expect(links?.parts.map((part) => part.key)).toEqual([`${PREFIX}links/00001.ndjson.gz`]);
  expect(bucket.lines(`${PREFIX}links/00001.ndjson.gz`)).toEqual([
    ['a', 'https://example.com/a', 1],
    ['b', null, 2],
  ]);
  const stored = (revisions?.parts ?? []).flatMap((part) => bucket.lines(part.key));
  const rows = db.prepare("SELECT * FROM revisions WHERE key <> 'k99' ORDER BY key, revision").all();
  expect(stored).toEqual(rows.map((row) => Object.values(row)));
  expect(revisions?.rows).toBe(2501);
});

it('repeats a failed step from the parts stored, and reports a failure until a job succeeded', async () => {
  const { db, control, d1 } = database();
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  db.exec("INSERT INTO links VALUES ('a', 'x', 1); INSERT INTO revisions VALUES ('a', 1, 'n')");
  const backup = backupOf(d1);
  // The plan and the first table are read, the second fails.
  const reads = control.queries;
  control.fail = 1;
  await backup.runBackup(storage, bucket.bucket, NOW);
  expect(control.queries).toBe(reads + 1);
  expect(backup.backupStatus(storage, bucket.bucket).due).toBe(NOW + BACKUP_ERROR_RETRY_MS);
  const done = await runJob(backup, storage, bucket, NOW + BACKUP_ERROR_RETRY_MS);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'ok', last_key: PREFIX });

  control.fail = 3;
  await runJob(backup, storage, bucket, backup.nextRun(done));
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'failed', last_key: PREFIX });
  // The retry runs: still a failure to report, until it succeeded.
  const { due } = backup.backupStatus(storage, bucket.bucket);
  await backup.runBackup(storage, bucket.bucket, due);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'running', retrying: true });
  await runJob(backup, storage, bucket, due + 1000);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'ok' });
  expect(backup.backupStatus(storage, bucket.bucket).facts).not.toHaveProperty('retrying');
});

it("runs each step inside the app's own, named by the backup, and counts what goes wrong there", async () => {
  const { db, control, d1 } = database();
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  db.exec("INSERT INTO links VALUES ('a', 'x', 1)");
  const steps: string[] = [];
  const backup = backupOf(d1, async (step, job, run) => {
    steps.push(`${step} ${job}`);
    await run();
  });
  control.fail = 1;
  await backup.runBackup(storage, bucket.bucket, NOW);
  await runJob(backup, storage, bucket, NOW + BACKUP_ERROR_RETRY_MS);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'ok', last_key: PREFIX });
  const job = PREFIX.split('/')[1] ?? '';
  expect(steps).toEqual([`export ${job}`, `export ${job}`, `finish ${job}`]);
});

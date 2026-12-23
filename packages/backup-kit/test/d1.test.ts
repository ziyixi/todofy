/**
 * The daily backup of a D1 database (src/d1.ts) over node:sqlite: what a page reads, the manifest, and a job that goes
 * on after a failure. The job itself (retries, retention, manual runs) is write.test.ts's; Links and Tasks run theirs on
 * real D1 and R2. Synthetic values only.
 */
import { expect, it, vi } from 'vitest';
import {
  d1Backup,
  BACKUP_ERROR_RETRY_MS,
  BACKUP_KEEP,
  BACKUP_KEY,
  type BackupState,
  LATEST,
  MANIFEST,
  manifestParts,
  type AroundStep,
  type BackupPart,
} from '../src/index.ts';
import { Bucket, clock, database, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

const TABLES = `CREATE TABLE links(key TEXT PRIMARY KEY, target TEXT, revision INTEGER) WITHOUT ROWID;
  CREATE TABLE revisions(key TEXT, revision INTEGER, note TEXT, PRIMARY KEY (key, revision)) WITHOUT ROWID;`;

const backupOf = (d1: D1Database, around?: AroundStep) =>
  d1Backup(d1, {
    format: 'sample-backup-v1',
    section: 'sample',
    clock,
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
  const { db, d1 } = database(TABLES);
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

it('ends a silent D1 read after 30 seconds and retries the unfinished step', async () => {
  const { d1, db, control } = database(TABLES);
  db.exec("INSERT INTO links VALUES ('a', 'example', 1)");
  const backup = backupOf(d1);
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  control.silent = /FROM links/u;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let ended = false;
    const work = backup.runBackup(storage, bucket.bucket, NOW).then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    await work;
    expect(storage.kv.get<BackupState>(BACKUP_KEY)?.job?.errors).toBe(1);
    expect(backup.backupStatus(storage, bucket.bucket).due).toBe(NOW + BACKUP_ERROR_RETRY_MS);
  } finally {
    vi.useRealTimers();
  }
  control.silent = null;
  await runJob(backup, storage, bucket, NOW + BACKUP_ERROR_RETRY_MS);
  expect(bucket.lines(`${PREFIX}links/00001.ndjson.gz`)).toEqual([['a', 'example', 1]]);
});

it('keeps the previous latest pointer if the last D1 table loses its part before publication', async () => {
  const { d1, db } = database(TABLES);
  db.exec("INSERT INTO links VALUES ('a','example',1); INSERT INTO revisions VALUES ('a',1,'note')");
  const backup = backupOf(d1);
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  const earlier = JSON.stringify({ key: 'backups/2026-11-27T052300Z/' });
  await bucket.put(LATEST, earlier);
  await backup.runBackup(storage, bucket.bucket, NOW);
  const key = PREFIX + 'revisions/00001.ndjson.gz';
  expect(bucket.objects.delete(key)).toBe(true);
  await runJob(backup, storage, bucket, NOW + 1000);
  expect(storage.kv.get<BackupState>(BACKUP_KEY)?.error_code).toBe('part_missing');
  expect(bucket.objects.has(PREFIX + MANIFEST)).toBe(false);
  expect(bucket.text(LATEST)).toBe(earlier);
});

it('repeats a failed step from the parts stored, and reports a failure until a job succeeded', async () => {
  const { db, control, d1 } = database(TABLES);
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
  await runJob(backup, storage, bucket, NOW + BACKUP_ERROR_RETRY_MS);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'ok', last_key: PREFIX });

  control.fail = 3;
  expect(backup.backupStatus(storage, bucket.bucket).due).toBe(NOW + 86_400_000);
  await runJob(backup, storage, bucket, NOW + 86_400_000);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'failed', last_key: PREFIX });
  // The retry runs: still a failure to report, until it succeeded.
  const { due } = backup.backupStatus(storage, bucket.bucket);
  await backup.runBackup(storage, bucket.bucket, due);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'running', retrying: true });
  await runJob(backup, storage, bucket, due + 1000);
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'ok' });
  expect(backup.backupStatus(storage, bucket.bucket).facts).not.toHaveProperty('retrying');
});

it('in rowid order reads the rows that were there when the job planned, and none that came later', async () => {
  // `sequence` is the rowid itself, `n` is not.
  const { db, control, d1 } = database(
    `CREATE TABLE lists(id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE items(sequence INTEGER PRIMARY KEY, list TEXT REFERENCES lists(id), note TEXT);
    CREATE TABLE empty(id TEXT PRIMARY KEY);`,
  );
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  db.exec("INSERT INTO lists VALUES ('z', 'first'), ('a', 'second')");
  const insert = db.prepare('INSERT INTO items(list, note) VALUES (?, ?)');
  for (let n = 0; n < 2300; n++) insert.run(n % 2 ? 'a' : 'z', `note ${String(n)}`);
  insert.run('a', 'x'.repeat(600_000));
  // A gap in the rowids: the newest one is not the number of rows.
  db.exec('DELETE FROM items WHERE sequence = 7');
  const backup = d1Backup(d1, {
    format: 'sample-backup-v1',
    section: 'sample',
    clock,
    tables: [
      { name: 'lists', columns: ['id', 'title'], key: ['id'] },
      { name: 'items', columns: ['sequence', 'list', 'note'], key: ['sequence'] },
      { name: 'empty', columns: ['id'], key: ['id'] },
    ],
    order: 'rowid',
    changes: { field: 'changes', read: () => Promise.resolve(1) },
  });
  // The second table's first read fails after the plan: what is written meanwhile is not in the backup.
  const planned = 1 + 3 + 1;
  let late = false;
  vi.spyOn(bucket, 'put').mockImplementationOnce(() => {
    db.exec("INSERT INTO lists VALUES ('late', 'after the plan')");
    insert.run('late', 'names a list the backup has not read');
    late = true;
    return Promise.reject(new Error('synthetic R2 failure'));
  });
  await backup.runBackup(storage, bucket.bucket, NOW);
  expect(late).toBe(true);
  expect(control.queries).toBe(planned);
  await runJob(backup, storage, bucket, NOW + BACKUP_ERROR_RETRY_MS);
  const manifest = JSON.parse(bucket.text(PREFIX + MANIFEST)) as {
    sample: { tables: { name: string; rows: number; max_rowid: number; parts: BackupPart[] }[] };
  };
  const tables = manifest.sample.tables;
  expect(tables.map(({ name, rows, max_rowid }) => [name, rows, max_rowid])).toEqual([
    ['lists', 2, 2],
    ['items', 2300, 2301],
    ['empty', 0, 0],
  ]);
  const rows = (index: number) => (tables[index]?.parts ?? []).flatMap((part) => bucket.lines(part.key) as unknown[][]);
  expect(rows(0)).toEqual([
    ['z', 'first'],
    ['a', 'second'],
  ]);
  expect(rows(1).map((row) => row[0])).toEqual(Array.from({ length: 2301 }, (_, n) => n + 1).filter((n) => n !== 7));
});

it('goes on in the next step with a part of its own, in either order, after a table without rows', async () => {
  for (const order of ['key', 'rowid'] as const) {
    const { db, d1 } = database(
      'CREATE TABLE empty(id TEXT PRIMARY KEY); CREATE TABLE notes(id INTEGER PRIMARY KEY, note TEXT);',
    );
    // Ten rows of 1 MiB: a step ends with the fourth.
    const insert = db.prepare('INSERT INTO notes(note) VALUES (?)');
    for (let n = 0; n < 10; n++) insert.run('x'.repeat(1_048_576));
    const { storage } = objectStorage('');
    const bucket = new Bucket();
    const tables = [
      { name: 'empty', columns: ['id'], key: ['id'] },
      { name: 'notes', columns: ['id', 'note'], key: ['id'] },
    ];
    await runJob(d1Backup(d1, { format: 'sample-backup-v1', clock, tables, order }), storage, bucket, NOW);
    const manifest = JSON.parse(bucket.text(PREFIX + MANIFEST)) as { tables: { rows: number; parts: BackupPart[] }[] };
    expect(manifest.tables[1]?.parts.map(({ key, rows }) => [key, rows])).toEqual([
      [`${PREFIX}notes/00001.ndjson.gz`, 4],
      [`${PREFIX}notes/00002.ndjson.gz`, 4],
      [`${PREFIX}notes/00003.ndjson.gz`, 2],
    ]);
    const rows = (manifest.tables[1]?.parts ?? []).flatMap((part) => bucket.lines(part.key) as unknown[][]);
    expect(rows.map(([id]) => id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  }
});

it('plans every table at one moment, so no row names one the backup lacks', async () => {
  const { db, d1 } = database(
    'CREATE TABLE lists(id TEXT PRIMARY KEY); CREATE TABLE items(id INTEGER PRIMARY KEY, list TEXT);',
  );
  // Between two reads that are not one batch, someone adds a list and an item in it.
  let batched = false;
  let added = 0;
  const live = (statement: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => live(statement.bind(...values)),
      first: () => statement.first(),
      async all() {
        const answer = await statement.all();
        if (!batched)
          db.exec(`INSERT INTO lists VALUES ('l${++added}'); INSERT INTO items(list) VALUES ('l${added}');`);
        return answer;
      },
    }) as unknown as D1PreparedStatement;
  const busy = {
    prepare: (query: string) => live(d1.prepare(query)),
    async batch(statements: D1PreparedStatement[]) {
      batched = true;
      const answers = await d1.batch(statements);
      batched = false;
      return answers;
    },
  } as unknown as D1Database;
  db.exec("INSERT INTO lists VALUES ('l0'); INSERT INTO items(list) VALUES ('l0')");
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  const tables = [
    { name: 'lists', columns: ['id'], key: ['id'] },
    { name: 'items', columns: ['id', 'list'], key: ['id'] },
  ];
  await runJob(d1Backup(busy, { format: 'sample-backup-v1', clock, tables, order: 'rowid' }), storage, bucket, NOW);
  expect(added).toBeGreaterThan(0);
  expect(bucket.lines(`${PREFIX}lists/00001.ndjson.gz`)).toEqual([['l0']]);
  expect(bucket.lines(`${PREFIX}items/00001.ndjson.gz`)).toEqual([[1, 'l0']]);
});

it('writes the tables into the manifest itself for an app without a section, a page of long rows at a time', async () => {
  const { db, d1, control } = database(TABLES);
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  db.exec("INSERT INTO links VALUES ('a', 'x', 1), ('b', 'y', 1), ('c', 'z', 1)");
  // 600,000 bytes each: one alone fills a page.
  for (const key of ['d', 'e']) db.prepare('INSERT INTO links VALUES (?, ?, 1)').run(key, '汉'.repeat(200_000));
  const links = { name: 'links', columns: ['key', 'target'], key: ['key'], pageRows: 2 };
  const backup = d1Backup(d1, { format: 'sample-backup-v1', clock, tables: [links] });
  await runJob(backup, storage, bucket, NOW);
  // The migration, then pages of two rows, of one before a long one, of each long one, and of none.
  expect(control.queries).toBe(6);
  const text = bucket.text(PREFIX + MANIFEST);
  const manifest = JSON.parse(text) as { tables: { rows: number }[] };
  expect(Object.keys(manifest)).toEqual(['format', 'started_at', 'created_at', 'schema_version', 'tables']);
  expect(manifest.tables[0]?.rows).toBe(5);
  expect(manifestParts(text, PREFIX, backup.format, backup.families)).toHaveLength(1);
});

it('leaves out rows its filter excludes, and reads the files the rows name as one more family', async () => {
  const { db, d1 } = database(TABLES);
  const { storage } = objectStorage('');
  const bucket = new Bucket();
  db.exec("INSERT INTO links VALUES ('a', 'x', 2), ('b', 'open', 1), ('c', 'y', 1)");
  const reads: unknown[] = [];
  const backup = d1Backup(d1, {
    format: 'sample-backup-v1',
    section: 'sample',
    clock,
    // An OR in the filter opens nothing the cursor passed.
    tables: [
      { name: 'links', columns: ['key', 'target'], key: ['key'], where: "revision>1 OR target<>'open'", pageRows: 2 },
    ],
    files: {
      name: 'texts',
      read: (last, started) => {
        // The rows that name the files are stored first; without the files the backup is not complete.
        reads.push([last, started, bucket.objects.has(`${PREFIX}links/00001.ndjson.gz`)]);
        if (reads.length === 1) return Promise.reject(new Error('synthetic R2 failure'));
        const row = JSON.stringify([last ? 'c' : 'a', 'text']);
        return Promise.resolve({ rows: [row], last: last ? ['c'] : ['a'], bytes: row.length, end: last !== null });
      },
    },
    changes: { field: 'change_mark', read: () => Promise.resolve(0) },
  });
  await runJob(backup, storage, bucket, NOW);
  expect(bucket.lines(`${PREFIX}links/00001.ndjson.gz`)).toEqual([
    ['a', 'x'],
    ['c', 'y'],
  ]);
  expect(bucket.lines(`${PREFIX}texts/00001.ndjson.gz`)).toEqual([
    ['a', 'text'],
    ['c', 'text'],
  ]);
  expect(reads).toEqual([
    [null, NOW, true],
    [null, NOW, true],
    [['a'], NOW, true],
  ]);
  const text = bucket.text(PREFIX + MANIFEST);
  const { sample } = JSON.parse(text) as { sample: { files: { rows: number; parts: BackupPart[] } } };
  expect(sample.files).toMatchObject({ name: 'texts', rows: 2 });
  expect(manifestParts(text, PREFIX, backup.format, backup.families)).toHaveLength(2);
});

it("keeps the app's number of backups, never fewer than the kit's unless its rows expire", async () => {
  for (const [keep, expires, left] of [
    [undefined, false, BACKUP_KEEP],
    [2, false, BACKUP_KEEP],
    [BACKUP_KEEP + 3, false, BACKUP_KEEP + 3],
    [2, true, 2],
  ] as const) {
    const { d1 } = database(TABLES);
    const { storage } = objectStorage('');
    const bucket = new Bucket();
    for (let n = 1; n <= BACKUP_KEEP + 5; n++)
      await bucket.put(`backups/2026-10-${String(n).padStart(2, '0')}T052300Z/${MANIFEST}`, '{}');
    const tables = [{ name: 'links', columns: ['key'], key: ['key'] }];
    await runJob(
      d1Backup(d1, { format: 'sample-backup-v1', clock, tables, expires, ...(keep && { keep }) }),
      storage,
      bucket,
      NOW,
    );
    expect(
      [...bucket.objects.keys()].filter((key) => key.endsWith(MANIFEST)),
      String(keep),
    ).toHaveLength(left);
  }
});

it("runs each step inside the app's own, named by the backup, and counts what goes wrong there", async () => {
  const { db, control, d1 } = database(TABLES);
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

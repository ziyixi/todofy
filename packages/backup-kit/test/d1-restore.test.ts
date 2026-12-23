/**
 * The way back of a D1 database (src/d1-restore.ts, src/d1-store.ts) over node:sqlite: which database it fills and which
 * it never touches, what is in it afterwards, and what the object does while Storage has nothing to say. Links exercises the same
 * path in workerd with real D1 and R2. Synthetic values only.
 */
import { SOON_RETRY_MS } from '@ziyixi/backup-copy';
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, it, vi } from 'vitest';
import { d1StoreHost, type D1StoreConfig } from '../src/d1-store.ts';
import {
  d1Backup,
  d1Gate,
  LATEST,
  MANIFEST,
  RESTORE_KEY,
  RESTORE_TABLE,
  storePart,
  type D1Section,
  type D1RestoreConfig,
  type D1RestoreState,
} from '../src/index.ts';
import { storeReport } from '../src/store.ts';
import { Bucket, clock, database, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

const HOUR = 3_600_000;
const SCHEMA = `
  CREATE TABLE projects(id TEXT PRIMARY KEY, title TEXT NOT NULL);
  CREATE TABLE tasks(id TEXT PRIMARY KEY, project TEXT REFERENCES projects(id), title TEXT, rank REAL, day INTEGER);
  CREATE TABLE done(sequence INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL);
  CREATE TABLE board(id TEXT PRIMARY KEY, columns TEXT NOT NULL, revision INTEGER NOT NULL);
  CREATE TABLE changes(sequence INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL);
  CREATE TABLE titles(title TEXT PRIMARY KEY);
  INSERT INTO board VALUES ('board', '[]', 1);
  CREATE TRIGGER task_added AFTER INSERT ON tasks BEGIN INSERT INTO changes(task) VALUES (new.id); END;
  CREATE TRIGGER board_gone AFTER DELETE ON board BEGIN INSERT INTO changes(task) VALUES ('board'); END;`;
const BACKUP: D1StoreConfig['backup'] = {
  format: 'sample-backup-v1',
  section: 'sample',
  clock,
  order: 'rowid',
  tables: [
    { name: 'projects', columns: ['id', 'title'], key: ['id'] },
    { name: 'tasks', columns: ['id', 'project', 'title', 'rank', 'day'], key: ['id'] },
    { name: 'done', columns: ['sequence', 'task'], key: ['sequence'] },
    { name: 'board', columns: ['id', 'columns', 'revision'], key: ['id'] },
  ],
};
const RESTORE: D1RestoreConfig = {
  seeds: { board: 'revision = 1' },
  finish: ({ tables }) => [`INSERT INTO titles SELECT DISTINCT title FROM tasks WHERE ${String(tables.length)} = 4`],
};

/** The helpers' database with a batch that is a transaction, as D1's is. */
function d1Database() {
  const made = database(SCHEMA);
  made.db.exec('PRAGMA foreign_keys = ON');
  const batch = async (statements: { all: () => Promise<unknown> }[]) => {
    made.db.exec('BEGIN');
    try {
      // node:sqlite answers at once: the promises are settled when they are made.
      const answers = await Promise.all(statements.map((statement) => statement.all()));
      made.db.exec('COMMIT');
      return answers;
    } catch (error) {
      made.db.exec('ROLLBACK');
      throw error;
    }
  };
  return { ...made, d1: Object.assign(made.d1, { batch }) };
}
const rows = (db: DatabaseSync, table: string) => {
  const statement = db.prepare(`SELECT * FROM ${table} ORDER BY 1`);
  statement.setReadBigInts(true);
  return statement.all();
};
const schemaOf = (db: DatabaseSync) =>
  db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all();

let bucket: Bucket;
let source: ReturnType<typeof d1Database>;

/** A database with data, and its backup in `bucket`. */
beforeEach(async () => {
  bucket = new Bucket();
  source = d1Database();
  source.db.exec(`INSERT INTO projects VALUES ('home', '家 “quoted”'), ('work', 'back\\slash');
    UPDATE board SET columns = '["now"]', revision = 2;
    INSERT INTO done(sequence, task) VALUES (7, 'a'), (9, 'b')`);
  const insert = source.db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)');
  for (let n = 0; n < 2300; n++)
    insert.run(`t${String(n)}`, n % 2 ? 'home' : null, `task ${String(n)} 🙂\n\t"x"`, n / 8, 2 ** 40 + n);
  insert.run('long', 'work', '长'.repeat(500_000), null, 9_007_199_254_740_993n);
  source.db.exec("DELETE FROM changes; INSERT INTO tasks VALUES ('', NULL, '', -0.5, -1)");
  await runJob(d1Backup(source.d1, BACKUP), objectStorage('').storage, bucket);
});

/** An object over `target` and its Alarm. */
function objectOf(target: ReturnType<typeof d1Database>, config: Partial<D1StoreConfig> = {}) {
  const object = objectStorage('');
  const start = () =>
    d1StoreHost(object.storage, { db: target.d1, backup: BACKUP, restore: RESTORE, bucket: bucket.bucket, ...config });
  let host = start();
  let now = NOW + HOUR;
  return {
    ...object,
    get host() {
      return host;
    },
    get now() {
      return now;
    },
    /** The object is made again, as after a release: what it only remembered is gone. */
    renew() {
      host = start();
    },
    serves: () => host.serves(now),
    /** The Alarm at its due time, until `end`; answers how often it rang. */
    async run(end: number) {
      let rang = 0;
      for (; host.due(now) <= end && rang < 500; rang++) {
        now = Math.max(now, host.due(now));
        await host.step(now);
      }
      now = Math.max(now, end);
      return rang;
    },
  };
}

it('fills an empty database row for row, without its triggers, and backs it up again', async () => {
  const target = d1Database();
  const before = schemaOf(target.db);
  const object = objectOf(target);

  // The first request finds the restore to do and starts it; the rows come with the Alarm.
  expect(await object.serves()).toBe(false);
  expect(storeReport(object.host.report(object.now), object.now).signals).toContainEqual(
    expect.objectContaining({ code: 'maintenance_mode' }),
  );
  await object.run(object.now + 60_000);

  expect(await object.serves()).toBe(true);
  for (const table of ['projects', 'tasks', 'done', 'board'])
    expect(rows(target.db, table), table).toEqual(rows(source.db, table));
  // Only rows that nobody restored tell of a change; the app's own last step made the titles.
  expect(rows(target.db, 'changes')).toEqual([]);
  expect(rows(target.db, 'titles')).toHaveLength(2302);
  expect(schemaOf(target.db)).toEqual(before);
  target.db.exec("INSERT INTO done(task) VALUES ('next'); INSERT INTO tasks(id) VALUES ('new')");
  expect(rows(target.db, 'done').at(-1)).toMatchObject({ sequence: 10n });
  expect(rows(target.db, 'changes')).toEqual([expect.objectContaining({ task: 'new' })]);
  expect(object.host.report(object.now)).toMatchObject({ restoring: false, backup: { status: 'ok' } });
  expect(JSON.parse(bucket.text(LATEST))).not.toEqual({ key: PREFIX });
});

it('never writes to a database with a row, however it came and whatever the object remembers', async () => {
  const target = d1Database();
  target.db.exec("INSERT INTO titles VALUES ('only this')");
  const object = objectOf(target);
  expect(await object.serves()).toBe(true);
  await object.run(object.now + HOUR);
  expect(rows(target.db, 'tasks')).toEqual([]);
  expect(rows(target.db, 'board')).toEqual([{ id: 'board', columns: '[]', revision: 1n }]);

  // A row that comes between the look and the restore's first transaction.
  const racing = d1Database();
  const { d1 } = racing;
  const batch = d1.batch.bind(d1);
  let raced = false;
  d1.batch = ((statements: D1PreparedStatement[]) => {
    if (!raced && statements.length > 6) {
      raced = true;
      racing.db.exec("INSERT INTO projects VALUES ('mine', 'written meanwhile')");
    }
    return batch(statements);
  }) as typeof d1.batch;
  const other = objectOf(racing);
  await other.serves();
  await other.run(other.now + HOUR);
  expect(raced).toBe(true);
  expect(rows(racing.db, 'projects')).toEqual([{ id: 'mine', title: 'written meanwhile' }]);
  expect(rows(racing.db, 'tasks')).toEqual([]);
  expect(await other.serves()).toBe(true);
});

it('goes on where it stopped: a lost answer, an object without its state, a bucket that fails', async () => {
  const target = d1Database();
  const object = objectOf(target);
  await object.serves();
  const batch = target.d1.batch.bind(target.d1);
  let lost = 0;
  target.d1.batch = (async (statements: D1PreparedStatement[]) => {
    const answers = await batch(statements);
    if (lost++ % 2 === 0) throw new Error('synthetic: the answer was lost');
    return answers;
  }) as typeof target.d1.batch;
  await object.run(object.now + 90_000);
  target.d1.batch = batch;
  expect(target.db.prepare(`SELECT backup FROM ${RESTORE_TABLE}`).get()).toEqual({ backup: PREFIX });

  // Another object, that knows nothing: the database says what is under way.
  const heir = objectOf(target);
  expect(await heir.serves()).toBe(false);
  bucket.failGets = 2;
  await heir.run(heir.now + 5 * 60_000);
  expect(heir.storage.kv.get<D1RestoreState>(RESTORE_KEY)).toMatchObject({ phase: 'done', rows: 2307 });
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));
});

it('accepts ordered tables and columns from an earlier migration, leaving new defaults in place', async () => {
  const target = d1Database();
  target.db.exec(`INSERT INTO d1_migrations(name) VALUES ('0003_added.sql');
    ALTER TABLE projects ADD COLUMN color TEXT DEFAULT 'blue';
    CREATE TABLE settings(day INTEGER PRIMARY KEY);
    INSERT INTO settings VALUES (1)`);
  const newer = {
    ...BACKUP,
    tables: [
      ...BACKUP.tables.map((table) =>
        table.name === 'projects' ? { ...table, columns: [...table.columns, 'color'] } : table,
      ),
      { name: 'settings', columns: ['day'], key: ['day'] },
    ],
  };
  const object = objectOf(target, { backup: newer, restore: { seeds: { ...RESTORE.seeds, settings: 'day = 1' } } });
  expect(await object.serves()).toBe(false);
  await object.run(object.now + 60_000);
  expect(await object.serves()).toBe(true);
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));
  expect(rows(target.db, 'projects')).toEqual(rows(source.db, 'projects').map((row) => ({ ...row, color: 'blue' })));
  expect(rows(target.db, 'settings')).toEqual([{ day: 1n }]);
});

it.each(['0001_init.sql', '0003_drop.sql', 'not_applied.sql'])(
  'skips declared retired tables only across the migration that dropped them (%s)',
  async (drop) => {
    const backup = { ...BACKUP, tables: BACKUP.tables.filter((table) => table.name !== 'board') };
    const target = d1Database();
    target.db.exec("INSERT INTO d1_migrations(name) VALUES ('0003_drop.sql'); DROP TABLE board");
    const restore = { retiredTables: { board: drop } };
    const object = objectOf(target, { backup, restore });
    expect(await object.serves()).toBe(false);
    await object.run(object.now + 60_000);
    const accepted = drop === '0003_drop.sql';
    expect(await object.serves(), drop).toBe(accepted);
    expect(rows(target.db, 'tasks')).toEqual(accepted ? rows(source.db, 'tasks') : []);
    expect(target.db.prepare("SELECT name FROM sqlite_schema WHERE name='board'").get()).toBeUndefined();
  },
);

it('refuses a missing column from the same migration before creating the marker', async () => {
  const target = d1Database();
  target.db.exec('ALTER TABLE projects ADD COLUMN color TEXT');
  const tables = BACKUP.tables.map((table) =>
    table.name === 'projects' ? { ...table, columns: [...table.columns, 'color'] } : table,
  );
  const object = objectOf(target, { backup: { ...BACKUP, tables } });
  const before = schemaOf(target.db);
  expect(await object.serves()).toBe(false);
  expect(schemaOf(target.db)).toEqual(before);
});

it('does not reuse a previous database’s ready flag when D1 cannot be checked on restart', async () => {
  const target = d1Database();
  target.db.exec("INSERT INTO projects VALUES ('mine', 'saved')");
  const object = objectOf(target);
  expect(await object.serves()).toBe(true);
  target.db.exec('DELETE FROM projects');
  object.renew();
  target.control.fail = 1;
  await expect(object.serves()).rejects.toThrow('synthetic D1 failure');
  expect(await object.serves()).toBe(false);
  await object.run(object.now + 60_000);
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));
});

it('keeps a database closed when latest or its manifest is unreadable', async () => {
  const original = bucket.text(PREFIX + MANIFEST);
  for (const change of [
    () => bucket.put(LATEST, 'not-json'),
    () => bucket.put(LATEST, JSON.stringify({ key: 'backups/../' })),
    () => bucket.delete([PREFIX + MANIFEST]),
    () => bucket.put(PREFIX + MANIFEST, original.replace('sample-backup-v1', 'other-backup-v1')),
    () => bucket.put(PREFIX + MANIFEST, original.replace('"sample"', '"other"')),
    () => bucket.put(PREFIX + MANIFEST, original.replace('"projects"', '"other"')),
    () => bucket.put(PREFIX + MANIFEST, original.replace('tasks/00001.ndjson.gz', 'tasks/../extra.ndjson.gz')),
    () => bucket.put(PREFIX + MANIFEST, original.replace(PREFIX + 'tasks/00001.ndjson.gz', '/outside.ndjson.gz')),
    () => {
      const manifest = JSON.parse(original) as { sample: { tables: unknown[] } };
      manifest.sample.tables.pop();
      return bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
    },
  ]) {
    await bucket.put(LATEST, JSON.stringify({ key: PREFIX }));
    await bucket.put(PREFIX + MANIFEST, original);
    await change();
    const target = d1Database();
    const before = schemaOf(target.db);
    const object = objectOf(target);
    expect(await object.serves()).toBe(false);
    expect(schemaOf(target.db)).toEqual(before);
    expect(rows(target.db, 'tasks')).toEqual([]);
  }
});

it('does not open a restored database for a well-hashed part with an extra field in one row', async () => {
  const manifest = JSON.parse(bucket.text(PREFIX + MANIFEST)) as { sample: D1Section };
  const first = manifest.sample.tables[0];
  if (!first) throw new Error('Synthetic table is missing');
  const part = await storePart(bucket.bucket, PREFIX + 'projects/00001.ndjson.gz', [
    '["home","title","extra"]',
    '["work","title"]',
  ]);
  Object.assign(first, { bytes: part.bytes, parts: [part] });
  await bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
  const target = d1Database();
  const object = objectOf(target);
  expect(await object.serves()).toBe(false);
  await object.run(object.now + 10 * 60_000);
  expect(object.values.get(RESTORE_KEY)).toMatchObject({ phase: 'failed', error_code: 'rows_mismatch' });
  expect(await object.serves()).toBe(false);
  expect(target.db.prepare('SELECT backup FROM restore_running').get()).toEqual({ backup: PREFIX });
});

it('stays closed on a damaged part, tries again every hour, and closes nothing for a backup it cannot use', async () => {
  const part = `${PREFIX}tasks/00001.ndjson.gz`;
  const whole = bucket.objects.get(part);
  bucket.objects.set(part, { data: new Uint8Array([1, 2, 3]), meta: undefined });
  const target = d1Database();
  const object = objectOf(target);
  await object.serves();
  await object.run(object.now + 10 * 60_000);
  expect(await object.serves()).toBe(false);
  expect(object.values.get(RESTORE_KEY)).toMatchObject({ phase: 'failed', error_code: 'part_hash_mismatch' });
  if (whole) bucket.objects.set(part, whole);
  await object.run(object.now + HOUR);
  expect(await object.serves()).toBe(true);

  // A backup of a later release, and one with a part gone: the database stays as it is, closed.
  const manifest = bucket.text(PREFIX + MANIFEST);
  await bucket.put(LATEST, JSON.stringify({ key: PREFIX }));
  for (const spoil of [
    () => bucket.put(PREFIX + MANIFEST, manifest.replace('0002_notes.sql', '0003_later.sql')),
    () => bucket.put(PREFIX + MANIFEST, manifest.replace('"rank"', '"later"')),
    () => bucket.delete([`${PREFIX}done/00001.ndjson.gz`]),
  ]) {
    await bucket.put(PREFIX + MANIFEST, manifest);
    await spoil();
    const next = d1Database();
    const before = schemaOf(next.db);
    const closed = objectOf(next);
    expect(await closed.serves()).toBe(false);
    await closed.run(closed.now + 60_000);
    expect(closed.host.report(closed.now).restoring).toBe(true);
    expect(schemaOf(next.db)).toEqual(before);
  }
});

it('serves an app without any backup at once, backs nothing up while it is empty, and restores a database lost later', async () => {
  bucket = new Bucket();
  let target = d1Database();
  const object = objectStorage('');
  const config = { backup: BACKUP, restore: RESTORE, bucket: bucket.bucket };
  let host = d1StoreHost(object.storage, { ...config, db: target.d1 });
  expect(await host.serves(NOW)).toBe(true);
  expect(host.report(NOW).restoring).toBe(false);
  let now = NOW;
  const until = async (end: number) => {
    for (let rang = 0; host.due(now) <= end; rang++) {
      if (rang > 100) throw new Error('the Alarm never rests');
      now = Math.max(now, host.due(now));
      await host.step(now);
    }
    now = end;
  };
  await until(now + 26 * HOUR);
  expect([...bucket.objects.keys()]).toEqual([]);

  target.db.exec("INSERT INTO projects VALUES ('first', 'one')");
  await until(now + 26 * HOUR);
  expect(bucket.objects.has(LATEST)).toBe(true);

  // The same account, a new database in the old one's place.
  target = d1Database();
  host = d1StoreHost(object.storage, { ...config, db: target.d1 });
  expect(await host.serves(now)).toBe(false);
  await until(now + 60_000);
  expect(await host.serves(now)).toBe(true);
  expect(rows(target.db, 'projects')).toEqual([{ id: 'first', title: 'one' }]);
});

/** Storage with the backup's copy in Dropbox, and a new account's empty bucket. */
async function newAccount(refuse: string) {
  const copies = new FakeBackupObjects();
  for (const [key, { data }] of bucket.objects) if (key !== LATEST) await copies.preload(key, data.slice());
  copies.fault = { refuse };
  bucket = new Bucket();
  return copies;
}

it('resumes a pending pull on its own clock even without another request', async () => {
  const copies = await newAccount('NOT_CONFIGURED');
  const target = d1Database();
  const object = objectOf(target, { copies });
  expect(await object.serves()).toBe(false);
  expect(object.host.due(object.now)).toBe(object.now + SOON_RETRY_MS);
  copies.fault = {};
  await object.run(object.now + SOON_RETRY_MS + 60_000);
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));
  expect(await object.serves()).toBe(true);
});

it('waits for Storage however long it has no Dropbox, then fetches the copy and restores it', async () => {
  const copies = await newAccount('NOT_CONFIGURED');
  const target = d1Database();
  const object = objectOf(target, { copies });
  expect(await object.serves()).toBe(false);
  await object.run(object.now + 30 * HOUR);
  expect(await object.serves()).toBe(false);
  // It has spoken: what goes wrong now is not a Storage that is not there.
  copies.fault = { refuse: 'synthetic failure' };
  await object.run(object.now + 5 * HOUR);
  expect(await object.serves()).toBe(false);
  expect(object.host.report(object.now)).toMatchObject({ restoring: true, copy: { code: 'list_failed' } });
  copies.fault = {};
  await object.run(object.now + 2 * HOUR);
  expect(await object.serves()).toBe(true);
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));
});

it('serves an empty database after an hour without a word from Storage, or when Storage does not know the app', async () => {
  const copies = await newAccount('synthetic failure');
  const target = d1Database();
  const object = objectOf(target, { copies });
  expect(await object.serves()).toBe(false);
  await object.run(object.now + 2 * HOUR);
  expect(await object.serves()).toBe(true);
  // Nobody has written yet, so the copy still comes back when Storage is there.
  copies.fault = {};
  await object.run(object.now + 2 * HOUR);
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));

  copies.fault = { refuse: 'CALLER_NOT_ALLOWED' };
  expect(await objectOf(d1Database(), { copies, bucket: new Bucket().bucket }).serves()).toBe(true);
});

it('stays closed when Dropbox has a copy that cannot be read, until a backup is in the bucket', async () => {
  const files = [...bucket.objects];
  const copies = await newAccount('');
  copies.fault = {};
  await copies.preload(PREFIX + MANIFEST, new TextEncoder().encode('{}'));
  const target = d1Database();
  const object = objectOf(target, { copies });
  await object.serves();
  await object.run(object.now + 12 * HOUR);
  expect(await object.serves()).toBe(false);
  for (const [key, { data }] of files) await bucket.put(key, data);
  await object.run(object.now + 2 * HOUR);
  expect(rows(target.db, 'tasks')).toEqual(rows(source.db, 'tasks'));
});

it('lets a Worker through once its database has data, and asks the object about an empty one each time', async () => {
  const target = d1Database();
  const gate = d1Gate(RESTORE.seeds);
  const ask = vi.fn(() => Promise.resolve(true));
  expect(await gate(target.d1, ask)).toBe(true);
  expect(await gate(target.d1, ask)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(2);
  target.db.exec(`INSERT INTO projects VALUES ('a', 'b'); CREATE TABLE ${RESTORE_TABLE}(backup TEXT);
    INSERT INTO ${RESTORE_TABLE} VALUES ('${PREFIX}')`);
  ask.mockResolvedValue(false);
  expect(await gate(target.d1, ask)).toBe(false);
  target.db.exec(`DROP TABLE ${RESTORE_TABLE}`);
  expect(await gate(target.d1, ask)).toBe(true);
  const { queries } = target.control;
  expect(await gate(target.d1, ask)).toBe(true);
  expect([ask.mock.calls.length, target.control.queries]).toEqual([3, queries]);
});

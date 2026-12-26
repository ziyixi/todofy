/**
 * The shared restore (src/restore.ts) over node:sqlite and a bucket in memory: backups the shared job wrote, restored
 * by rowid and by key with the KV family, the refusals, failed steps, the app's hooks, a drill's end and states written
 * before the kit. Each app's own tests restore into its real schema. Synthetic values only.
 */
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { jobKey } from '@ziyixi/worker-jobs';
import {
  BACKUP_KEY,
  LATEST,
  MANIFEST,
  RESTORE_CONTINUE_MS,
  RESTORE_KEY,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  RESTORE_STEP_PARTS,
  type RestoreState,
  type SqlBackupConfig,
  sqlBackup,
  sqlRestore,
  storePart,
  type BackupStorage,
} from '../src/index.ts';
import { Bucket, clock, DAILY, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

const ROWID = `
  CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, data BLOB);
  CREATE TABLE derived (n INTEGER);
  CREATE TABLE op_runs (id TEXT, outcome TEXT);
`;
const SOURCE = `${ROWID}
  INSERT INTO items (name, data) VALUES ('a', NULL), ('b', x'00ff'), ('c', 'text');
  DELETE FROM items WHERE name = 'c';
  INSERT INTO derived VALUES (1);
  INSERT INTO op_runs VALUES ('run-1', 'succeeded');
`;
const rowidConfig: SqlBackupConfig = {
  format: 'synthetic-backup-v1',
  schemaVersion: 3,
  clock,
  excludedTables: ['derived'],
  excluded: { tables: ['derived'], kv: ['backup', 'restore'] },
  order: 'rowid',
  noDataRows: { op_runs: "outcome IS 'refused'" },
  kvSkip: ['backup', 'restore', jobKey(DAILY)],
};
const KEYED = `
  CREATE TABLE objects (ns TEXT NOT NULL, key TEXT NOT NULL, size INTEGER, PRIMARY KEY (ns, key)) WITHOUT ROWID;
  CREATE TABLE keys (id TEXT PRIMARY KEY, secret TEXT);
`;
const keyConfig: SqlBackupConfig = {
  format: 'synthetic-keyed-v1',
  schemaVersion: 1,
  clock,
  excludedTables: [],
  excluded: { tables: [] },
  order: 'key',
  rowFilters: { keys: "id <> 'cursor'" },
  noDataRows: { keys: "id = 'cursor'" },
};

/** A backup of a source store, written by the shared job into `bucket`. */
async function backedUp(config: SqlBackupConfig, schema: string, seed?: (storage: BackupStorage) => void) {
  const source = objectStorage(schema);
  seed?.(source.storage);
  const bucket = new Bucket();
  await runJob(sqlBackup(config), source.storage, bucket);
  return { source, bucket };
}

/** Steps from `now` until the restore ends; answers the steps taken. */
async function restoreAll(restore: ReturnType<typeof sqlRestore>, storage: BackupStorage, bucket: Bucket, now = NOW) {
  let steps = 0;
  for (let next: number | null = now; next !== null && steps < 50; steps++)
    next = await restore.restoreStep(storage, bucket.bucket, next);
  return steps;
}

const rows = (db: DatabaseSync, query: string) => db.prepare(query).all();
const manifestOf = (bucket: Bucket) =>
  JSON.parse(bucket.text(`${PREFIX}${MANIFEST}`)) as Record<string, unknown> & { tables: Record<string, unknown>[] };
const putManifest = (bucket: Bucket, manifest: unknown) => bucket.put(`${PREFIX}${MANIFEST}`, JSON.stringify(manifest));

it('leaves alone the table `wrangler dev` keeps in a local store', async () => {
  const LOCAL = "CREATE TABLE __miniflare_do_name (name TEXT); INSERT INTO __miniflare_do_name VALUES ('owner');";
  const { bucket } = await backedUp(rowidConfig, `${SOURCE} ${LOCAL}`);
  expect(manifestOf(bucket).tables.map((table) => table.name)).not.toContain('__miniflare_do_name');
  const target = objectStorage(`${ROWID} ${LOCAL}`);
  const restore = sqlRestore(sqlBackup(rowidConfig));
  expect(await restore.startRestore(target.storage, bucket.bucket, '', NOW)).toMatchObject({ ok: true });
  await restoreAll(restore, target.storage, bucket);
  expect(restore.restoreState(target.storage)?.phase).toBe('done');
  expect(rows(target.db, 'SELECT name FROM __miniflare_do_name')).toEqual([{ name: 'owner' }]);
});

it('restores a backup by rowid with its KV keys, keeps sequences, runs the hooks and starts the next backup', async () => {
  const { source, bucket } = await backedUp(rowidConfig, SOURCE, (storage) => {
    storage.kv.put('settings', { theme: 'paper' });
    storage.kv.put('counter', 7);
  });
  const backup = sqlBackup(rowidConfig);
  const finished: string[] = [];
  const restore = sqlRestore(backup, {
    verify: (_sql, tables) => [{ name: 'extra', expected: tables.size, restored: tables.size, ok: true }],
    finish: (sql, state) => {
      finished.push(`${state.backup}:${sql.exec<{ n: number }>('SELECT count(*) AS n FROM items').one().n}`);
    },
  });
  const target = objectStorage(`${ROWID} INSERT INTO op_runs VALUES ('refused-1', 'refused');`);
  target.storage.kv.put(BACKUP_KEY, { status: 'never' });

  const started = await restore.startRestore(target.storage, bucket.bucket, '', NOW);
  expect(started).toMatchObject({
    ok: true,
    state: { backup: PREFIX, phase: 'running', backup_created_at: '2026-11-28T05:23:01Z' },
  });
  expect(rows(target.db, 'SELECT * FROM op_runs')).toEqual([]);
  expect(restore.restoreUnfinished(target.storage)).toBe(true);
  expect(restore.restoreDue(target.storage, NOW)).toBe(NOW);
  expect(await restoreAll(restore, target.storage, bucket)).toBe(1);

  const state = restore.restoreState(target.storage);
  expect(state).toMatchObject({ phase: 'done', finished_at: NOW, error_code: '', errors: 0 });
  expect(state?.verification).toEqual([
    { name: 'items', expected: 2, restored: 2, ok: true },
    { name: 'op_runs', expected: 1, restored: 1, ok: true },
    { name: 'kv', expected: 2, restored: 2, ok: true },
    { name: 'extra', expected: 3, restored: 3, ok: true },
  ]);
  expect(restore.restoreProgress(state as RestoreState)).toEqual({ loaded: 3, total: 3 });
  expect(rows(target.db, 'SELECT * FROM items ORDER BY id')).toEqual(
    rows(source.db, 'SELECT * FROM items ORDER BY id'),
  );
  expect(rows(target.db, 'SELECT * FROM derived')).toEqual([]);
  // The deleted third row's number is never handed out again.
  expect(rows(target.db, "SELECT seq FROM sqlite_sequence WHERE name = 'items'")).toEqual([{ seq: 3 }]);
  expect(target.storage.kv.get('settings')).toEqual({ theme: 'paper' });
  expect(target.storage.kv.get('counter')).toBe(7);
  expect(target.storage.kv.get(BACKUP_KEY)).toBeUndefined();
  // What was restored is backed up at once.
  expect(clock(target.storage.kv).due()).toBeLessThanOrEqual(NOW);
  expect(finished).toEqual([`${PREFIX}:2`]);
  expect(restore.restoreUnfinished(target.storage)).toBe(false);
  expect(restore.restoreDue(target.storage, NOW)).toBeNull();
  // Done: a second restore is refused by the store's data.
  expect(await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW)).toEqual({
    ok: false,
    code: 'store_not_empty',
  });
});

it('restores a backup by primary key with its row filter', async () => {
  const { source, bucket } = await backedUp(keyConfig, KEYED, (storage) => {
    storage.sql.exec("INSERT INTO objects VALUES ('b', 'x', 1), ('a', 'y', NULL), ('a', 'x', 3)");
    storage.sql.exec("INSERT INTO keys VALUES ('k1', 's1'), ('cursor', 'own')");
  });
  const restore = sqlRestore(sqlBackup(keyConfig));
  const target = objectStorage(`${KEYED} INSERT INTO keys VALUES ('cursor', 'fresh');`);
  expect(await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW)).toMatchObject({ ok: true });
  expect(rows(target.db, 'SELECT * FROM keys')).toEqual([]);
  await restoreAll(restore, target.storage, bucket);
  expect(restore.restoreState(target.storage)).toMatchObject({
    phase: 'done',
    verification: [
      { name: 'keys', expected: 1, restored: 1, ok: true },
      { name: 'objects', expected: 3, restored: 3, ok: true },
    ],
  });
  expect(rows(target.db, 'SELECT * FROM objects ORDER BY ns, key')).toEqual(
    rows(source.db, 'SELECT * FROM objects ORDER BY ns, key'),
  );
  expect(rows(target.db, 'SELECT * FROM keys')).toEqual([{ id: 'k1', secret: 's1' }]);
});

it('leaves out a table an older backup holds that this release excludes from its backups', async () => {
  // Backed up while items was still in the backups; this release leaves it out.
  const { bucket } = await backedUp(rowidConfig, SOURCE);
  const later = { ...rowidConfig, excludedTables: ['derived', 'items'] };
  // Without naming it retired, a manifest that lists an excluded table is refused.
  const strict = sqlRestore(sqlBackup(later));
  expect(await strict.startRestore(objectStorage(ROWID).storage, bucket.bucket, PREFIX, NOW)).toMatchObject({
    ok: false,
  });
  const restore = sqlRestore(sqlBackup(later), { retiredTables: ['items'] });
  const target = objectStorage(ROWID);
  expect(await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW)).toMatchObject({ ok: true });
  await restoreAll(restore, target.storage, bucket);
  expect(restore.restoreState(target.storage)).toMatchObject({
    phase: 'done',
    verification: [
      { name: 'op_runs', expected: 1, restored: 1, ok: true },
      { name: 'kv', expected: 0, restored: 0, ok: true },
    ],
  });
  expect(rows(target.db, 'SELECT * FROM items')).toEqual([]);
  expect(rows(target.db, 'SELECT * FROM op_runs')).toEqual([{ id: 'run-1', outcome: 'succeeded' }]);
});

it('leaves out a column an older backup holds that this release dropped', async () => {
  // Backed up while op_runs still had its outcome and items its data; this release dropped both.
  const { bucket } = await backedUp(rowidConfig, SOURCE);
  const TODAY = ROWID.replace(', data BLOB', '').replace(', outcome TEXT', '');
  const { noDataRows: _, ...later } = rowidConfig;
  // Without naming them retired, a manifest that lists a column this release lacks is refused.
  const strict = sqlRestore(sqlBackup(later));
  expect(await strict.startRestore(objectStorage(TODAY).storage, bucket.bucket, PREFIX, NOW)).toEqual({
    ok: false,
    code: 'backup_unsupported',
    table: 'items',
  });
  const restore = sqlRestore(sqlBackup(later), { retiredColumns: { items: ['data'], op_runs: ['outcome'] } });
  const target = objectStorage(TODAY);
  expect(await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW)).toMatchObject({ ok: true });
  await restoreAll(restore, target.storage, bucket);
  expect(restore.restoreState(target.storage)).toMatchObject({ phase: 'done', error_code: '' });
  expect(rows(target.db, 'SELECT * FROM items ORDER BY id')).toEqual([
    { id: 1, name: 'a' },
    { id: 2, name: 'b' },
  ]);
  expect(rows(target.db, 'SELECT * FROM op_runs')).toEqual([{ id: 'run-1' }]);
});

it('refuses what it cannot restore, and resumes or refuses an unfinished restore', async () => {
  const { bucket } = await backedUp(rowidConfig, SOURCE);
  const restore = sqlRestore(sqlBackup(rowidConfig));
  const empty = () => objectStorage(ROWID).storage;
  const refuse = async (code: string, mutate: (manifest: ReturnType<typeof manifestOf>) => unknown, table?: string) => {
    const copy = new Bucket();
    for (const [key, value] of bucket.objects) copy.objects.set(key, value);
    await putManifest(copy, mutate(manifestOf(bucket)));
    expect(await restore.startRestore(empty(), copy.bucket, PREFIX, NOW)).toEqual({
      ok: false,
      code,
      ...(table ? { table } : {}),
    });
  };

  expect(await restore.startRestore(empty(), bucket.bucket, 'backups/latest/', NOW)).toEqual({
    ok: false,
    code: 'invalid_backup',
  });
  expect(await restore.startRestore(objectStorage(SOURCE).storage, bucket.bucket, PREFIX, NOW)).toEqual({
    ok: false,
    code: 'store_not_empty',
  });
  expect(await restore.startRestore(empty(), undefined, PREFIX, NOW)).toEqual({ ok: false, code: 'backup_not_found' });
  expect(await restore.startRestore(empty(), new Bucket().bucket, '', NOW)).toEqual({
    ok: false,
    code: 'backup_not_found',
  });
  expect(await restore.startRestore(empty(), bucket.bucket, 'backups/2026-11-27T052300Z/', NOW)).toEqual({
    ok: false,
    code: 'backup_not_found',
  });
  // A bucket whose latest.json is broken, or names a backup that is not complete, is not one without a backup.
  for (const latest of ['{"key"', 'null', '{"key":"backups/"}', '{"key":"backups/2026-11-27T052300Z/"}']) {
    const copy = new Bucket();
    for (const [key, value] of bucket.objects) copy.objects.set(key, value);
    await copy.bucket.put(LATEST, latest);
    expect(await restore.startRestore(empty(), copy.bucket, '', NOW), latest).toEqual({
      ok: false,
      code: 'backup_unreadable',
    });
  }
  await refuse('backup_unreadable', () => 'not a manifest');
  await refuse('backup_unreadable', (manifest) => ({ ...manifest, format: 'other-v1' }));
  await refuse('backup_unreadable', (manifest) => ({ ...manifest, created_at: 'yesterday' }));
  await refuse('backup_unreadable', (manifest) => ({ ...manifest, kv: undefined }));
  await refuse('backup_unreadable', (manifest) => ({
    ...manifest,
    tables: manifest.tables.map((table) => ({
      ...table,
      parts: (table.parts as { key: string }[]).map((part) => ({ ...part, key: `backups/other/${part.key}` })),
    })),
  }));
  await refuse('backup_unsupported', (manifest) => ({ ...manifest, schema_version: 4 }));
  await refuse(
    'backup_unsupported',
    (manifest) => ({ ...manifest, tables: [{ ...manifest.tables[0], name: 'gone' }] }),
    'gone',
  );
  await refuse(
    'backup_unsupported',
    (manifest) => ({
      ...manifest,
      tables: [{ ...manifest.tables[0], columns: [...(manifest.tables[0]?.columns as string[]), 'later'] }],
    }),
    'items',
  );

  const storage = empty();
  expect(await restore.startRestore(storage, bucket.bucket, PREFIX, NOW)).toMatchObject({ ok: true });
  expect(await restore.startRestore(storage, bucket.bucket, 'backups/2026-11-27T052300Z/', NOW)).toEqual({
    ok: false,
    code: 'restore_running',
  });
  expect(await restore.startRestore(storage, bucket.bucket, PREFIX, NOW, { drill: true })).toEqual({
    ok: false,
    code: 'restore_running',
  });
  expect(await restore.startRestore(storage, bucket.bucket, '', NOW)).toMatchObject({
    ok: true,
    state: { backup: PREFIX },
  });
});

it('retries a failed step, fails after RESTORE_MAX_ERRORS in a row, and runs again when started again', async () => {
  const { bucket } = await backedUp(rowidConfig, SOURCE);
  const restore = sqlRestore(sqlBackup(rowidConfig), { unbound: 'backups_not_bound' });
  const target = objectStorage(ROWID);
  await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW);

  expect(await restore.restoreStep(target.storage, undefined, NOW)).toBe(NOW + RESTORE_RETRY_MS);
  expect(restore.restoreState(target.storage)).toMatchObject({
    phase: 'running',
    errors: 1,
    error_code: 'backups_not_bound',
  });
  const part = (manifestOf(bucket).tables[0]?.parts as { key: string }[])[0]?.key ?? '';
  const stored = bucket.objects.get(part);
  bucket.objects.set(part, { data: new Uint8Array([1, 2, 3]), meta: undefined });
  expect(await restore.restoreStep(target.storage, bucket.bucket, NOW)).toBe(NOW + RESTORE_RETRY_MS);
  expect(restore.restoreState(target.storage)).toMatchObject({ errors: 2, error_code: 'part_hash_mismatch' });
  bucket.objects.delete(part);
  expect(await restore.restoreStep(target.storage, bucket.bucket, NOW)).toBeNull();
  expect(restore.restoreState(target.storage)).toMatchObject({
    phase: 'failed',
    errors: RESTORE_MAX_ERRORS,
    error_code: 'part_missing',
    finished_at: NOW,
  });
  expect(restore.restoreDue(target.storage, NOW)).toBe(Infinity);
  expect(await restore.restoreStep(target.storage, bucket.bucket, NOW)).toBeNull();

  if (stored) bucket.objects.set(part, stored);
  expect(await restore.startRestore(target.storage, bucket.bucket, '', NOW)).toMatchObject({
    ok: true,
    state: { phase: 'running', errors: 0 },
  });
  await restoreAll(restore, target.storage, bucket);
  expect(restore.restoreState(target.storage)).toMatchObject({ phase: 'done', error_code: '' });

  // The part is the one its hash names, but holds fewer rows than the manifest says.
  const manifest = manifestOf(bucket);
  const [table, ...others] = manifest.tables;
  const [first, ...rest] = table?.parts as { rows: number }[];
  const parts = [{ ...first, rows: (first?.rows ?? 0) + 1 }, ...rest];
  await putManifest(bucket, { ...manifest, tables: [{ ...table, parts }, ...others] });
  const other = objectStorage(ROWID);
  await restore.startRestore(other.storage, bucket.bucket, PREFIX, NOW);
  await restore.restoreStep(other.storage, bucket.bucket, NOW);
  expect(restore.restoreState(other.storage)).toMatchObject({ errors: 1, error_code: 'part_rows_mismatch' });
});

it('loads at most RESTORE_STEP_PARTS parts a step, reads rows back and fails a count that differs', async () => {
  const backup = sqlBackup(rowidConfig);
  const restore = sqlRestore(backup);
  const bucket = new Bucket();
  const parts = [];
  for (let n = 1; n <= RESTORE_STEP_PARTS + 1; n++)
    parts.push(
      await storePart(bucket.bucket, `${PREFIX}tables/items/${String(n).padStart(5, '0')}.ndjson.gz`, [
        `[${n},"item ${n}",null]`,
      ]),
    );
  const items = {
    name: 'items',
    sql: '',
    columns: ['rowid', 'id', 'name', 'data'],
    max_rowid: 21,
    sequence: 21,
    rows: 22,
    bytes: 0,
    parts,
  };
  await putManifest(bucket, {
    format: rowidConfig.format,
    started_at: '2026-11-28T05:23:00Z',
    created_at: '2026-11-28T05:23:01Z',
    schema_version: 3,
    tables: [items],
    kv: { rows: 0, bytes: 0, parts: [] },
    excluded: rowidConfig.excluded,
  });
  await bucket.put(LATEST, JSON.stringify({ key: PREFIX }));
  const target = objectStorage(ROWID);
  expect(await restore.startRestore(target.storage, bucket.bucket, '', NOW)).toMatchObject({ ok: true });
  // Four columns in the manifest, three values in the rows: unreadable, before anything goes in.
  expect(await restore.restoreStep(target.storage, bucket.bucket, NOW)).toBe(NOW + RESTORE_RETRY_MS);
  expect(restore.restoreState(target.storage)).toMatchObject({
    error_code: 'part_unreadable',
    next: { table: 0, part: 0 },
  });

  const fixed = { ...items, parts: [] as typeof parts };
  for (let n = 1; n <= RESTORE_STEP_PARTS + 1; n++)
    fixed.parts.push(
      await storePart(bucket.bucket, `${PREFIX}tables/items/${String(n).padStart(5, '0')}.ndjson.gz`, [
        `[${n},${n},"item ${n}",null]`,
      ]),
    );
  await putManifest(bucket, { ...manifestOf(bucket), tables: [fixed] });
  const other = objectStorage(ROWID);
  await restore.startRestore(other.storage, bucket.bucket, '', NOW);
  expect(await restore.restoreStep(other.storage, bucket.bucket, NOW)).toBe(NOW + RESTORE_CONTINUE_MS);
  expect(restore.restoreState(other.storage)).toMatchObject({
    next: { table: 0, part: RESTORE_STEP_PARTS },
    loaded: { items: RESTORE_STEP_PARTS },
  });
  expect(await restore.restoreStep(other.storage, bucket.bucket, NOW + RESTORE_CONTINUE_MS)).toBeNull();
  // The manifest says 22 rows, the parts hold 21.
  expect(restore.restoreState(other.storage)).toMatchObject({
    phase: 'failed',
    error_code: 'verification_failed',
    verification: [
      { name: 'items', expected: 22, restored: 21, ok: false },
      { name: 'kv', expected: 0, restored: 0, ok: true },
    ],
  });
  expect(rows(other.db, "SELECT seq FROM sqlite_sequence WHERE name = 'items'")).toEqual([{ seq: 21 }]);
});

it('refuses two rows that collide under the target uniqueness constraint', async () => {
  const config = { ...rowidConfig, noDataRows: {} };
  const { bucket } = await backedUp(
    config,
    "CREATE TABLE codes (id INTEGER PRIMARY KEY,code TEXT); INSERT INTO codes VALUES (1,'a'),(2,'A');",
  );
  const { storage, db } = objectStorage('CREATE TABLE codes (id INTEGER PRIMARY KEY,code TEXT COLLATE NOCASE UNIQUE);');
  const restore = sqlRestore(sqlBackup(config));
  expect(await restore.startRestore(storage, bucket.bucket, PREFIX, NOW)).toMatchObject({ ok: true });
  await restore.restoreStep(storage, bucket.bucket, NOW);
  expect(restore.restoreState(storage)).toMatchObject({ error_code: 'insert_failed' });
  expect(rows(db, 'SELECT * FROM codes')).toEqual([]);
});

it('fails a part with a row the live table refuses or keeps as another value, and leaves nothing of it', async () => {
  const codes = (type: string) => `CREATE TABLE codes (id TEXT PRIMARY KEY, code ${type});`;
  for (const config of [rowidConfig, keyConfig]) {
    const { bucket } = await backedUp(
      { ...config, noDataRows: {} },
      `${codes('TEXT')} INSERT INTO codes VALUES ('a', 'x'), ('b', '007');`,
    );
    const restore = sqlRestore(sqlBackup({ ...config, noDataRows: {} }));
    for (const [type, code] of [
      ["TEXT CHECK (code <> '007')", 'insert_failed'],
      // Its affinity makes the text the number 7.
      ['INTEGER', 'row_mismatch'],
    ] as const) {
      const { storage, db } = objectStorage(codes(type));
      expect(await restore.startRestore(storage, bucket.bucket, PREFIX, NOW)).toMatchObject({ ok: true });
      expect(await restore.restoreStep(storage, bucket.bucket, NOW)).toBe(NOW + RESTORE_RETRY_MS);
      expect(restore.restoreState(storage)).toMatchObject({
        error_code: code,
        next: { table: 0, part: 0 },
        loaded: {},
      });
      expect(rows(db, 'SELECT * FROM codes')).toEqual([]);
    }
  }
});

it('counts what the store holds at the end: a row less or more fails the restore, one no backup holds does not', async () => {
  const cases: [SqlBackupConfig, string, string, string, number | null][] = [
    // Written by the restored rows themselves, after the table they touch was loaded.
    [rowidConfig, ROWID, SOURCE, 'AFTER INSERT ON op_runs BEGIN DELETE FROM items WHERE id = 1; END', 1],
    [rowidConfig, ROWID, SOURCE, "AFTER INSERT ON op_runs BEGIN INSERT INTO items (name) VALUES ('new'); END", 3],
    [
      keyConfig,
      KEYED,
      `${KEYED} INSERT INTO keys VALUES ('one', 'x');`,
      "AFTER INSERT ON keys WHEN new.id = 'one' BEGIN INSERT INTO keys VALUES ('cursor', '1'); END",
      null,
    ],
  ];
  for (const [config, schema, source, trigger, restored] of cases) {
    const { bucket } = await backedUp(config, source);
    const restore = sqlRestore(sqlBackup(config));
    const target = objectStorage(`${schema} CREATE TRIGGER late ${trigger};`);
    await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW);
    await restoreAll(restore, target.storage, bucket);
    const state = restore.restoreState(target.storage);
    if (restored === null) expect(state, trigger).toMatchObject({ phase: 'done', error_code: '' });
    else {
      expect(state, trigger).toMatchObject({ phase: 'failed', error_code: 'verification_failed' });
      expect(state?.verification).toContainEqual({ name: 'items', expected: 2, restored, ok: false });
    }
  }
});

it('fails a KV value the store keeps as another one, and a part whose rows have another shape', async () => {
  const { bucket } = await backedUp(rowidConfig, SOURCE, (storage) => {
    storage.kv.put('settings', { theme: 'paper' });
  });
  const restore = sqlRestore(sqlBackup(rowidConfig));
  const target = objectStorage(ROWID);
  await restore.startRestore(target.storage, bucket.bucket, PREFIX, NOW);
  const { kv } = target.storage;
  const put = kv.put.bind(kv);
  kv.put = (key: string, value: unknown) => {
    put(key, key === 'settings' ? { theme: 'plain' } : value);
  };
  await restore.restoreStep(target.storage, bucket.bucket, NOW);
  expect(restore.restoreState(target.storage)).toMatchObject({ error_code: 'row_mismatch' });
  expect(restore.restoreState(target.storage)?.loaded).toEqual({ items: 2, op_runs: 1 });
  expect(kv.get('settings')).toBeUndefined();
  kv.put = put;

  const manifest = manifestOf(bucket) as ReturnType<typeof manifestOf> & { kv: { parts: { key: string }[] } };
  const part = await storePart(bucket.bucket, manifest.kv.parts[0]?.key ?? '', ['["settings"]']);
  await putManifest(bucket, { ...manifest, kv: { rows: 1, parts: [part] } });
  const other = objectStorage(ROWID);
  await restore.startRestore(other.storage, bucket.bucket, PREFIX, NOW);
  await restore.restoreStep(other.storage, bucket.bucket, NOW);
  expect(restore.restoreState(other.storage)).toMatchObject({ error_code: 'part_unreadable' });
});

it('ends a drill by emptying the scratch, keeps its outcome and never finishes it for the app', async () => {
  const { bucket } = await backedUp(rowidConfig, SOURCE, (storage) => {
    storage.kv.put('settings', 1);
  });
  const hooks: number[] = [];
  const restore = sqlRestore(sqlBackup(rowidConfig), {
    finish: (sql) => {
      hooks.push(sql.exec<{ n: number }>('SELECT count(*) AS n FROM items').one().n);
    },
  });
  const scratch = objectStorage(ROWID);
  expect(await restore.startRestore(scratch.storage, bucket.bucket, '', NOW, { drill: true })).toMatchObject({
    ok: true,
    state: { drill: true, backup: PREFIX },
  });
  await restoreAll(restore, scratch.storage, bucket);

  expect(hooks).toEqual([2]);
  const state = restore.restoreState(scratch.storage);
  expect(state).toMatchObject({
    drill: true,
    phase: 'done',
    error_code: '',
    verification: [
      { name: 'items', expected: 2, restored: 2, ok: true },
      { name: 'op_runs', expected: 1, restored: 1, ok: true },
      { name: 'kv', expected: 1, restored: 1, ok: true },
    ],
  });
  for (const table of ['items', 'derived', 'op_runs', 'sqlite_sequence'])
    expect(rows(scratch.db, `SELECT * FROM ${table}`)).toEqual([]);
  expect([...scratch.values.keys()]).toEqual([RESTORE_KEY]);
  expect(restore.restoreUnfinished(scratch.storage)).toBe(true);
  expect(restore.restoreDue(scratch.storage, NOW)).toBe(Infinity);
  expect(await restore.startRestore(scratch.storage, bucket.bucket, '', NOW)).toEqual({
    ok: false,
    code: 'restore_running',
  });

  // The next drill starts over it; one that fails empties the scratch too.
  expect(await restore.startRestore(scratch.storage, bucket.bucket, '', NOW, { drill: true })).toMatchObject({
    ok: true,
    state: { phase: 'running' },
  });
  expect(await restore.restoreStep(scratch.storage, bucket.bucket, NOW)).toBeNull();
  expect(rows(scratch.db, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 0 }]);
  await restore.startRestore(scratch.storage, bucket.bucket, PREFIX, NOW, { drill: true });
  bucket.failGets = RESTORE_MAX_ERRORS;
  scratch.db.exec("INSERT INTO items (name) VALUES ('half')");
  for (let n = 0; n < RESTORE_MAX_ERRORS; n++) await restore.restoreStep(scratch.storage, bucket.bucket, NOW);
  expect(restore.restoreState(scratch.storage)).toMatchObject({
    drill: true,
    phase: 'failed',
    error_code: 'storage_error',
  });
  expect(rows(scratch.db, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 0 }]);
  expect([...scratch.values.keys()]).toEqual([RESTORE_KEY]);
});

it('reads a state written before the kit: the families cursor and a backup time in milliseconds', () => {
  const restore = sqlRestore(sqlBackup(rowidConfig));
  const { storage } = objectStorage(ROWID);
  const part = { key: `${PREFIX}kv/00001.ndjson.gz`, rows: 1, bytes: 10, sha256: 'a'.repeat(64) };
  storage.kv.put(RESTORE_KEY, {
    backup: PREFIX,
    phase: 'done',
    started_at: NOW,
    finished_at: NOW,
    schema_version: 3,
    backup_created_at: Date.parse('2026-11-28T05:23:01Z'),
    families: [{ name: 'kv', columns: null, rows: 1, parts: [part] }],
    next: { family: 1, part: 0 },
    loaded: { kv: 1 },
    errors: 0,
    error_code: '',
    verification: [],
  });
  const state = restore.restoreState(storage) as RestoreState;
  expect(state).toMatchObject({
    backup_created_at: '2026-11-28T05:23:01Z',
    next: { table: 1, part: 0 },
    tables: [{ name: 'kv', columns: null, rows: 1, parts: [part], sequence: null }],
  });
  expect('families' in state).toBe(false);
  expect(restore.restoreProgress(state)).toEqual({ loaded: 1, total: 1 });
});

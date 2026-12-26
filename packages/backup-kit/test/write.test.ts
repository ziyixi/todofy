/**
 * The shared backup job (src/write.ts) over node:sqlite and a bucket in memory: the layout and manifest bytes the apps
 * always wrote, bounded steps, rowid and key order, the KV family, manual jobs, failures and retention. Each app's own
 * tests pin its tables and schedule. Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { jobKey, RETRY_MS } from '@ziyixi/worker-jobs';
import {
  applyRetention,
  BACKUP_CONTINUE_MS,
  BACKUP_ERROR_RETRY_MS,
  BACKUP_KEEP,
  BACKUP_KEY,
  BACKUP_STALE_MS,
  BACKUP_STEP_BYTES,
  type BackupFacts,
  backupOps,
  type BackupState,
  DRILL_KEY,
  type DrillRecord,
  LATEST,
  MANIFEST,
  partKey,
  rowLine,
  sqlBackup,
  type SqlBackupConfig,
  storePart,
  timestamp,
} from '../src/index.ts';
import { Bucket, clock, DAILY, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

const ROWID = `
  CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, data BLOB);
  CREATE TABLE derived (n INTEGER);
  CREATE TABLE op_runs (id TEXT, outcome TEXT);
  INSERT INTO items (name, data) VALUES ('a', NULL), ('b', x'00ff');
  INSERT INTO derived VALUES (1);
`;
const rowidConfig: SqlBackupConfig = {
  format: 'synthetic-backup-v1',
  schemaVersion: 3,
  clock,
  // Whole names: the table `items` and the key `backup_note` are in the backup.
  excludedTables: ['derived', 'item'],
  excluded: { tables: ['derived'], kv: ['backup'] },
  order: 'rowid',
  noDataRows: { op_runs: "outcome IS 'refused'" },
  kvSkip: ['backup', jobKey(DAILY)],
  manual: true,
};

it('formats times, part keys and row lines as the apps did', () => {
  expect(timestamp(NOW + 456)).toBe('2026-11-28T05:23:00Z');
  expect(partKey(PREFIX, 'tables/items', 7)).toBe(`${PREFIX}tables/items/00007.ndjson.gz`);
  expect(rowLine([1, 'x', null, new Uint8Array([0, 255]).buffer])).toBe('[1,"x",null,{"blob":"AP8="}]');
});

it('stores a part gzipped with its SHA-256 in the manifest entry and the metadata', async () => {
  const bucket = new Bucket();
  const part = await storePart(bucket.bucket, `${PREFIX}kv/00001.ndjson.gz`, ['["a",1]', '["b",2]']);
  const stored = bucket.objects.get(part.key);
  expect(part).toEqual({
    key: `${PREFIX}kv/00001.ndjson.gz`,
    rows: 2,
    bytes: stored?.data.byteLength,
    sha256: createHash('sha256')
      .update(stored?.data ?? new Uint8Array())
      .digest('hex'),
  });
  expect(stored?.meta).toEqual({
    httpMetadata: { contentType: 'application/gzip' },
    customMetadata: { sha256: part.sha256 },
  });
  expect(bucket.lines(part.key)).toEqual([
    ['a', 1],
    ['b', 2],
  ]);
});

it('writes every table but the excluded ones by rowid, the KV family and a manual-aware manifest', async () => {
  const { storage, values } = objectStorage(ROWID);
  // SQLite deliberately reverses unordered scans. The rowid cursor still needs ascending rows.
  storage.sql.exec('PRAGMA reverse_unordered_selects=ON');
  values.set('backup_note', { on: true });
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const end = await runJob(backup, storage, bucket);
  const manifest = bucket.text(PREFIX + MANIFEST);
  const items = bucket.objects.get(`${PREFIX}tables/items/00001.ndjson.gz`);
  const kv = bucket.objects.get(`${PREFIX}kv/00001.ndjson.gz`);
  const sha = (data: Uint8Array | undefined) =>
    createHash('sha256')
      .update(data ?? new Uint8Array())
      .digest('hex');
  // The manifest's bytes: field order, one-space indent and every value as the apps always wrote them.
  expect(manifest).toBe(
    JSON.stringify(
      {
        format: 'synthetic-backup-v1',
        started_at: '2026-11-28T05:23:00Z',
        created_at: timestamp(end),
        schema_version: 3,
        trigger: 'scheduled',
        tables: [
          {
            name: 'items',
            sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, data BLOB)',
            columns: ['rowid', 'id', 'name', 'data'],
            max_rowid: 2,
            sequence: 2,
            rows: 2,
            bytes: items?.data.byteLength,
            parts: [
              {
                key: `${PREFIX}tables/items/00001.ndjson.gz`,
                rows: 2,
                bytes: items?.data.byteLength,
                sha256: sha(items?.data),
              },
            ],
          },
          {
            name: 'op_runs',
            sql: 'CREATE TABLE op_runs (id TEXT, outcome TEXT)',
            columns: ['rowid', 'id', 'outcome'],
            max_rowid: 0,
            sequence: null,
            rows: 0,
            bytes: 0,
            parts: [],
          },
        ],
        kv: {
          rows: 1,
          bytes: kv?.data.byteLength,
          parts: [{ key: `${PREFIX}kv/00001.ndjson.gz`, rows: 1, bytes: kv?.data.byteLength, sha256: sha(kv?.data) }],
        },
        excluded: { tables: ['derived'], kv: ['backup'] },
      },
      null,
      1,
    ),
  );
  expect(bucket.lines(`${PREFIX}tables/items/00001.ndjson.gz`)).toEqual([
    [1, 1, 'a', null],
    [2, 2, 'b', { blob: 'AP8=' }],
  ]);
  expect(bucket.lines(`${PREFIX}kv/00001.ndjson.gz`)).toEqual([['backup_note', { on: true }]]);
  expect(bucket.objects.get(PREFIX + MANIFEST)?.meta?.customMetadata).toEqual({ trigger: 'scheduled' });
  expect(JSON.parse(bucket.text(LATEST))).toEqual({ key: PREFIX });
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  expect(state).toMatchObject({
    status: 'ok',
    last_backup_at: end,
    last_key: PREFIX,
    failed_jobs: 0,
    job: null,
    since: NOW,
  });
  expect(backup.backupStatus(storage, bucket.bucket).due).toBe(NOW + 86_400_000);
});

it('reads by primary key with row filters, without the KV family or the manual trigger', async () => {
  const { storage, db } = objectStorage(`
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE usage (day TEXT, ns TEXT, n INTEGER, PRIMARY KEY (day, ns)) WITHOUT ROWID;
    INSERT INTO metadata VALUES ('secret', 's'), ('kept', 'k');
    INSERT INTO usage VALUES ('2026-11-02', 'b', 2), ('2026-11-01', 'a', 1);
  `);
  const backup = sqlBackup({
    format: 'keyed-backup-v1',
    schemaVersion: 1,
    clock,
    excludedTables: [],
    excluded: { tables: [], metadata_keys: ['secret'] },
    order: 'key',
    rowFilters: { metadata: "key NOT IN ('secret')" },
  });
  const bucket = new Bucket();
  await runJob(backup, storage, bucket, NOW);
  const prefix = `backups/${timestamp(NOW).replaceAll(':', '')}/`;
  const manifest = JSON.parse(bucket.text(prefix + MANIFEST)) as { tables: { key: string[]; rows: number }[] };
  expect(Object.keys(manifest)).toEqual(['format', 'started_at', 'created_at', 'schema_version', 'tables', 'excluded']);
  expect(manifest.tables.map((table) => Object.keys(table))).toEqual([
    ['name', 'sql', 'columns', 'key', 'rows', 'bytes', 'parts'],
    ['name', 'sql', 'columns', 'key', 'rows', 'bytes', 'parts'],
  ]);
  expect(manifest.tables.map((table) => [table.key, table.rows])).toEqual([
    [['key'], 1],
    [['day', 'ns'], 2],
  ]);
  expect(bucket.lines(`${prefix}tables/metadata/00001.ndjson.gz`)).toEqual([['kept', 'k']]);
  expect(bucket.lines(`${prefix}tables/usage/00001.ndjson.gz`)).toEqual([
    ['2026-11-01', 'a', 1],
    ['2026-11-02', 'b', 2],
  ]);
  expect(bucket.objects.get(prefix + MANIFEST)?.meta).toEqual({ httpMetadata: { contentType: 'application/json' } });
  const retention = bucket.lists.find(({ prefix }) => prefix === 'backups/');
  expect(retention).toBeDefined();
  expect(retention?.include).toBeUndefined();
  // A row the backup leaves out does not make the store hold data: a restore can still fill it.
  expect(backup.storeIsEmpty(storage.sql)).toBe(false);
  db.exec("DELETE FROM usage; DELETE FROM metadata WHERE key = 'kept'");
  expect(backup.storeIsEmpty(storage.sql)).toBe(true);
});

it('names the evidence files the rows point at, by their keys under evidence/, and refuses any other key', async () => {
  const { storage, db } = objectStorage(`
    CREATE TABLE files (key TEXT PRIMARY KEY, bytes INTEGER, rows INTEGER, sha256 TEXT) WITHOUT ROWID;
    INSERT INTO files VALUES ('evidence/days/1.gz', 5, 2, '${'0'.repeat(64)}');
  `);
  const backup = sqlBackup({
    format: 'evidence-backup-v1',
    schemaVersion: 1,
    clock,
    excludedTables: [],
    excluded: {},
    order: 'key',
    evidence: (sql) =>
      sql.exec<Record<string, SqlStorageValue>>('SELECT key, bytes, rows, sha256 FROM files').toArray() as never,
  });
  const bucket = new Bucket();
  await runJob(backup, storage, bucket, NOW);
  const prefix = `backups/${timestamp(NOW).replaceAll(':', '')}/`;
  expect((JSON.parse(bucket.text(prefix + MANIFEST)) as { evidence: unknown }).evidence).toEqual({
    root: 'evidence/',
    objects: [{ key: 'days/1.gz', sha256: '0'.repeat(64), bytes: 5 }],
    missing: [],
  });
  db.exec("UPDATE files SET key = 'elsewhere/1.gz'");
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const other = new Bucket();
  let now = NOW + 86_400_000;
  for (let step = 0; step < 5; step++) {
    await backup.runBackup(storage, other.bucket, now);
    now = backup.backupStatus(storage, other.bucket).due;
  }
  expect([...other.objects.keys()].filter((key) => key.endsWith(MANIFEST))).toEqual([]);
  log.mockRestore();
});

it('splits a store larger than a step into parts, by rowid up to the planned max, a failed step from where it was', async () => {
  // The first column is not the rowid, and a deleted row leaves a gap.
  // `small` is done in the first step, which must not end the backup of `big`.
  const { storage, db } = objectStorage(
    'CREATE TABLE big (name TEXT PRIMARY KEY, pad TEXT); CREATE TABLE small (n); INSERT INTO small VALUES (1);',
  );
  const pad = 'x'.repeat(1 << 20);
  for (let row = 1; row <= 10; row++) db.prepare('INSERT INTO big VALUES (?, ?)').run(`row ${row}`, pad);
  db.exec("DELETE FROM big WHERE name = 'row 3'");
  const backup = sqlBackup({
    format: 'synthetic-backup-v1',
    schemaVersion: 1,
    clock,
    excludedTables: [],
    excluded: {},
    order: 'rowid',
  });
  const bucket = new Bucket();
  await backup.runBackup(storage, bucket.bucket, NOW);
  // Rows written after the plan are past max_rowid and wait for the next backup.
  db.prepare('INSERT INTO big VALUES (?, ?)').run('late', 'late');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  bucket.failPuts = 1;
  await runJob(backup, storage, bucket, NOW + BACKUP_CONTINUE_MS);
  log.mockRestore();
  const manifest = JSON.parse(bucket.text(PREFIX + MANIFEST)) as {
    tables: { max_rowid: number; rows: number; parts: { key: string; rows: number }[] }[];
  };
  const [table] = manifest.tables;
  expect(table).toMatchObject({ max_rowid: 10, rows: 9 });
  const stored = table?.parts.flatMap(({ key }) => bucket.lines(key)) as unknown[][];
  expect(stored.map((row) => row.slice(0, 2))).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10].map((row) => [row, `row ${row}`]));
  // A step reads until BACKUP_STEP_BYTES of row JSON: four 1 MiB rows, then the next step.
  expect(BACKUP_STEP_BYTES).toBe(4 << 20);
  expect(table?.parts.map((part) => part.rows)).toEqual([4, 4, 1]);
});

it('goes on after the last primary key and the last KV key in the next step, and reads each once', async () => {
  const { storage, db, values } = objectStorage(
    'CREATE TABLE big (n INTEGER, day TEXT, pad TEXT, PRIMARY KEY (day, n)) WITHOUT ROWID;',
  );
  const pad = 'x'.repeat(1 << 20);
  const rows = ['a', 'b', 'c'].flatMap((day) => [1, 2, 3].map((n): [number, string] => [n, day]));
  // Stored out of order: the backup reads by key, whose order is not the columns', and `n` starts over within each day.
  for (const [n, day] of [...rows].reverse()) db.prepare('INSERT INTO big VALUES (?, ?, ?)').run(n, day, pad);
  const keys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
  for (const key of [...keys].reverse()) values.set(key, pad);
  const backup = sqlBackup({
    format: 'keyed-backup-v1',
    schemaVersion: 1,
    clock,
    excludedTables: [],
    excluded: {},
    order: 'key',
    kvSkip: ['backup', jobKey(DAILY)],
  });
  const bucket = new Bucket();
  await runJob(backup, storage, bucket);
  interface Family {
    rows: number;
    parts: { key: string; rows: number }[];
  }
  const manifest = JSON.parse(bucket.text(PREFIX + MANIFEST)) as { tables: Family[]; kv: Family };
  /** The first `columns` values of every line a family stored, in order. */
  const stored = (family: Family | undefined, columns: number) =>
    family?.parts.flatMap(({ key }) => bucket.lines(key)).map((line) => (line as unknown[]).slice(0, columns));
  // A step reads four 1 MiB values: k1 to k4, then k5, k6 and two rows, then the rows left.
  expect(manifest.kv.parts.map((part) => part.rows)).toEqual([4, 2]);
  expect(stored(manifest.kv, 1)).toEqual(keys.map((key) => [key]));
  expect(manifest.tables.map((table) => [table.rows, table.parts.map((part) => part.rows)])).toEqual([[9, [2, 4, 3]]]);
  expect(stored(manifest.tables[0], 2)).toEqual(rows);
});

it('takes every table the app made, and fails on one whose name it cannot write instead of leaving it out', () => {
  const made = `CREATE TABLE _own (id TEXT PRIMARY KEY); CREATE TABLE sqliteish (id TEXT PRIMARY KEY);
    CREATE TABLE _cf_METADATA (n INTEGER); CREATE TABLE __miniflare_do_name (name TEXT);`;
  const { storage, db } = objectStorage(made);
  const backup = sqlBackup({ ...rowidConfig, noDataRows: {} });
  expect(backup.storeTables(storage.sql).map((table) => table.name)).toEqual(['_own', 'sqliteish']);
  db.exec('CREATE TABLE "Two Words" (id TEXT PRIMARY KEY)');
  expect(() => backup.storeTables(storage.sql)).toThrow('backup_table_name');
});

it('refuses to read a table without a primary key by key, instead of leaving it out', () => {
  const { storage } = objectStorage('CREATE TABLE loose (n INTEGER); INSERT INTO loose VALUES (1);');
  const config = { ...rowidConfig, excludedTables: [], noDataRows: {} };
  expect(
    sqlBackup(config)
      .storeTables(storage.sql)
      .map((table) => table.name),
  ).toEqual(['loose']);
  expect(() => sqlBackup({ ...config, order: 'key' }).storeTables(storage.sql)).toThrow('backup_table_key');
});

it('looks into the tables for a manual job only when the caller asks whether the store is empty', () => {
  const { storage } = objectStorage(ROWID);
  const read = vi.spyOn(storage.sql, 'exec');
  const facts = sqlBackup(rowidConfig).manualFacts(storage, new Bucket().bucket);
  expect(facts).toMatchObject({ configured: true, active: false, lastComplete: null });
  expect(read).not.toHaveBeenCalled();
  expect(facts.empty).toBe(false);
  expect(read).toHaveBeenCalled();
});

it('writes nothing for an empty store, and its no-data rows do not count', async () => {
  const { storage, db } = objectStorage(ROWID);
  db.exec("DELETE FROM items; INSERT INTO op_runs VALUES ('r', 'refused');");
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  expect(backup.storeIsEmpty(storage.sql)).toBe(true);
  await backup.runBackup(storage, bucket.bucket, NOW);
  expect(bucket.objects.size).toBe(0);
  expect(backup.backupStatus(storage, bucket.bucket)).toEqual({
    facts: { status: 'never', last_backup_at: null, last_key: '', since: null },
    due: NOW + 86_400_000,
  });
  backup.deleteNoDataRows(storage.sql);
  expect(db.prepare('SELECT count(*) AS n FROM op_runs').get()).toEqual({ n: 0 });
});

it('fails a try after three failed steps and starts over an hour later, until it backs up', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  let now = NOW;
  for (let job = 1; job <= 3; job++) {
    bucket.failPuts = 3;
    for (let step = 0; step < 3; step++) {
      await backup.runBackup(storage, bucket.bucket, now);
      now = backup.backupStatus(storage, bucket.bucket).due;
    }
    expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({
      status: 'failed',
      error_code: 'storage_error',
      failed_jobs: job,
      job: null,
    });
  }
  expect(now).toBe(NOW + 3 * (RETRY_MS + 2 * BACKUP_ERROR_RETRY_MS));
  const logged = log.mock.calls.map(
    ([line]) => (JSON.parse(String(line)) as { backup: Record<string, unknown> }).backup,
  );
  expect(logged.filter((fields) => 'failed' in fields)).toEqual(
    Array.from({ length: 3 }, () => ({
      failed: 'storage_error',
      prefix: expect.stringMatching(/^backups\//) as unknown,
      trigger: 'scheduled',
    })),
  );
  expect(backupOps(backup.backupStatus(storage, bucket.bucket).facts, NOW + BACKUP_STALE_MS + 1).signals).toEqual([
    { code: 'backup_stale', metrics: { has_backup: 0, cause_storage_error: 1 } },
    { code: 'backup_failed', metrics: { cause_storage_error: 1 } },
  ]);
});

it.each(['missing', 'size', 'digest'])('refuses to publish a backup with a %s part mismatch', async (change) => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  await backup.runBackup(storage, bucket.bucket, NOW);
  const key = `${PREFIX}tables/items/00001.ndjson.gz`;
  const part = bucket.objects.get(key);
  if (!part) throw new Error('Synthetic part was not stored');
  if (change === 'missing') bucket.objects.delete(key);
  else if (change === 'size') part.data = part.data.slice(1);
  else part.meta = { customMetadata: { sha256: '0'.repeat(64) } };
  await runJob(backup, storage, bucket, NOW + BACKUP_CONTINUE_MS);
  expect(bucket.objects.has(PREFIX + MANIFEST)).toBe(false);
  expect(bucket.objects.has(LATEST)).toBe(false);
  expect(backup.backupStatus(storage, bucket.bucket).facts?.status).toBe('failed');
  expect(storage.kv.get<BackupState>(BACKUP_KEY)?.error_code).toBe(
    change === 'missing' ? 'part_missing' : 'part_mismatch',
  );
  bucket.pageSize = 1;
  await runJob(backup, storage, bucket, backup.backupStatus(storage, bucket.bucket).due);
  expect(backup.backupStatus(storage, bucket.bucket).facts?.status).toBe('ok');
  expect(bucket.objects.has(LATEST)).toBe(true);
});

it('is complete once its manifest and then latest.json are stored, and not before', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const lost: string[] = [];
  const put = bucket.put.bind(bucket);
  // The finish step's puts fail in turn: the manifest, then latest.json, each once.
  bucket.put = (key, value, options) => {
    if ((key !== PREFIX + MANIFEST && key !== LATEST) || lost.includes(key)) return put(key, value, options);
    lost.push(key);
    return Promise.reject(new Error('synthetic R2 failure'));
  };
  let now = NOW;
  const seen: unknown[] = [];
  for (let step = 0; step < 10 && backup.backupStatus(storage, bucket.bucket).facts?.status !== 'ok'; step++) {
    await backup.runBackup(storage, bucket.bucket, now);
    now = backup.backupStatus(storage, bucket.bucket).due;
    if (lost.length)
      seen.push([backup.backupStatus(storage, bucket.bucket).facts?.status, bucket.objects.has(PREFIX + MANIFEST)]);
    if (seen.length < 3) expect(bucket.objects.has(LATEST)).toBe(false);
  }
  expect(lost).toEqual([PREFIX + MANIFEST, LATEST]);
  expect(seen).toEqual([
    ['running', false],
    ['running', true],
    ['ok', true],
  ]);
  expect(JSON.parse(bucket.text(LATEST))).toEqual({ key: PREFIX });
});

it('stays complete when the cleanup after it fails, and says so', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const list = bucket.list.bind(bucket);
  bucket.list = (options) =>
    options.prefix === PREFIX ? list(options) : Promise.reject(new RangeError('synthetic R2 failure'));
  await runJob(backup, storage, bucket);
  expect(backup.backupStatus(storage, bucket.bucket)).toMatchObject({
    facts: { status: 'ok', last_key: PREFIX },
    due: NOW + 86_400_000,
  });
  expect(log.mock.calls.map(([line]) => String(line))).toContain('{"backup":{"retention_error":"RangeError"}}');
  log.mockRestore();
});

it('says when backups stopped, whatever the last job did, and that one failed until one succeeds', () => {
  const now = NOW + 30 * 86_400_000;
  const old = now - BACKUP_STALE_MS;
  const codes = (facts: Partial<BackupFacts>) =>
    backupOps({ status: 'ok', last_backup_at: null, since: null, ...facts }, now).signals.map(({ code }) => code);
  for (const status of ['ok', 'running', 'failed'] as const) {
    const failed = status === 'failed' ? ['backup_failed'] : [];
    expect(codes({ status, last_backup_at: old, since: 0 }), status).toEqual(failed);
    expect(codes({ status, last_backup_at: old - 1, since: 0 }), status).toEqual(['backup_stale', ...failed]);
    expect(codes({ status, since: old - 1 }), status).toEqual(['backup_stale', ...failed]);
  }
  expect(codes({ status: 'running', last_backup_at: now, retrying: true })).toEqual(['backup_failed']);
  expect(codes({ status: 'never' })).toEqual([]);
  expect(backupOps({ status: 'ok', last_backup_at: old - 1000, since: 0 }, now)).toMatchObject({
    counters: { backup_age_seconds: BACKUP_STALE_MS / 1000 + 1 },
    signals: [{ code: 'backup_stale', metrics: { age_seconds: BACKUP_STALE_MS / 1000 + 1, has_backup: 1 } }],
  });
});

it("counts a backup the next day's took over from as failed", async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  await backup.runBackup(storage, bucket.bucket, NOW);
  await backup.runBackup(storage, bucket.bucket, NOW + 86_400_000);
  expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({
    error_code: 'job_too_late',
    failed_jobs: 1,
    job: { slot: NOW + 86_400_000 },
  });
  expect(backup.backupStatus(storage, bucket.bucket).facts).toMatchObject({ status: 'running', retrying: true });
});

it('ends a try whose time is up, and the next one starts a backup of its own', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  await backup.runBackup(storage, bucket.bucket, NOW);
  const late = NOW + DAILY.timeoutMinutes * 60_000;
  await backup.runBackup(storage, bucket.bucket, late);
  expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({
    error_code: 'job_timeout',
    failed_jobs: 1,
    job: null,
  });
  expect(backup.backupStatus(storage, bucket.bucket)).toMatchObject({
    facts: { status: 'failed' },
    due: late + RETRY_MS,
  });
  await runJob(backup, storage, bucket, late + RETRY_MS);
  expect(JSON.parse(bucket.text(LATEST))).toEqual({ key: 'backups/2026-11-28T082300Z/' });
  // Its retention took the unfinished one with it.
  expect([...bucket.objects.keys()].filter((key) => key.startsWith(PREFIX))).toEqual([]);
});

it('runs a manual job without moving the schedule and reports its end in the step that stores it', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  await runJob(backup, storage, bucket);
  const later = NOW + 3_600_000;
  backup.startManual(storage, 'run-1', later);
  expect(() => {
    backup.startManual(storage, 'run-2', later);
  }).toThrow('backup_busy');
  expect(backup.manualProgress(storage, 'run-1')).toBe('queued');
  const ended = vi.fn();
  let now = later;
  for (let step = 0; step < 10 && storage.kv.get<BackupState>(BACKUP_KEY)?.job; step++) {
    await backup.runBackup(storage, bucket.bucket, now, ended);
    now += BACKUP_CONTINUE_MS;
  }
  expect(ended).toHaveBeenCalledOnce();
  expect(ended.mock.calls[0]?.[0]).toMatchObject({
    runId: 'run-1',
    succeeded: true,
    code: null,
    counters: { rows: 2, parts: 1 },
  });
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  expect(state).toMatchObject({ failed_jobs: 0, last_key: 'backups/2026-11-28T062300Z/' });
  expect(backup.backupStatus(storage, bucket.bucket).due).toBe(NOW + 86_400_000);
  expect(bucket.objects.get(`backups/2026-11-28T062300Z/${MANIFEST}`)?.meta?.customMetadata).toEqual({
    trigger: 'manual',
  });
});

it('leaves the failed scheduled jobs and the schedule as they were when a manual job fails', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  bucket.failPuts = 3;
  await runJob(backup, storage, bucket);
  const failed = backup.backupStatus(storage, bucket.bucket);
  expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({ failed_jobs: 1, job: null });
  let now = NOW + 600_000;
  backup.startManual(storage, 'run-1', now);
  bucket.failPuts = 3;
  const ended = vi.fn();
  for (let step = 0; step < 10 && storage.kv.get<BackupState>(BACKUP_KEY)?.job; step++) {
    await backup.runBackup(storage, bucket.bucket, now, ended);
    now += BACKUP_ERROR_RETRY_MS;
  }
  expect(ended.mock.calls).toEqual([[{ runId: 'run-1', succeeded: false, code: 'storage_error', counters: {} }]]);
  expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({ failed_jobs: 1, job: null });
  expect(backup.backupStatus(storage, bucket.bucket).due).toBe(failed.due);
  log.mockRestore();
});

it('deletes nothing when the listing of the backups does not end', async () => {
  const bucket = new Bucket();
  for (let n = 1; n <= 9; n++) await bucket.put(`backups/2026-11-0${String(n)}T052300Z/${MANIFEST}`, '{}');
  const list = bucket.list.bind(bucket);
  let pages = 0;
  bucket.list = async (options) => ({ ...(await list(options)), truncated: ++pages < 10, cursor: String(pages) });
  const before = bucket.objects.size;
  await applyRetention(bucket.bucket, 'backups/2026-11-10T052300Z/', { keep: 20 });
  expect([pages, bucket.objects.size]).toEqual([10, before]);
  pages = -Infinity;
  await expect(applyRetention(bucket.bucket, 'backups/2026-11-10T052300Z/', { keep: 2 })).rejects.toThrow(
    'Too many objects under the backups',
  );
  expect(bucket.objects.size).toBe(before);
});

it('keeps the newest scheduled backups and the newest manual one, and deletes older incomplete prefixes', async () => {
  const bucket = new Bucket();
  const day = (n: number) => `backups/2026-11-${String(n).padStart(2, '0')}T052300Z/`;
  for (let n = 1; n <= 5; n++) {
    await bucket.put(day(n) + MANIFEST, '{}', {
      customMetadata: { trigger: n === 2 || n === 3 ? 'manual' : 'scheduled' },
    });
    await bucket.put(`${day(n)}tables/a/00001.ndjson.gz`, 'x');
  }
  await bucket.put(`${day(6)}tables/a/00001.ndjson.gz`, 'incomplete');
  await applyRetention(bucket.bucket, day(7), { keep: 2, manual: false });
  expect([...bucket.objects.keys()].map((key) => key.slice(8, 18)).filter((v, i, all) => all.indexOf(v) === i)).toEqual(
    ['2026-11-03', '2026-11-05'],
  );
  // A manual backup takes no scheduled one's place, takes the older manual one's, and touches nothing newer.
  for (const n of [1, 9]) await bucket.put(day(n) + MANIFEST, '{}');
  await applyRetention(bucket.bucket, day(8), { keep: 2, manual: true });
  expect([...bucket.objects.keys()].filter((key) => key.endsWith(MANIFEST))).toEqual(
    [5, 1, 9].map((n) => day(n) + MANIFEST),
  );
  const plain = new Bucket();
  for (let n = 1; n <= 3; n++) await plain.put(day(n) + MANIFEST, '{}', { customMetadata: { trigger: 'manual' } });
  await applyRetention(plain.bucket, day(4), { keep: 2 });
  // Without manual backups the metadata is never read: only the newest keep - 1 complete ones stay beside `current`.
  expect([...plain.objects.keys()]).toEqual([day(3) + MANIFEST]);
  expect(plain.lists[0]?.include).toBeUndefined();
});

it('deletes every object of an old backup, more than one R2 call takes', async () => {
  const bucket = new Bucket();
  const old = 'backups/2026-11-01T052300Z/';
  for (let n = 1; n <= 2100; n++) await bucket.put(`${old}a/${String(n)}`, 'x');
  await bucket.put(`backups/2026-11-02T052300Z/${MANIFEST}`, '{}');
  await applyRetention(bucket.bucket, 'backups/2026-11-03T052300Z/', { keep: 2 });
  expect([...bucket.objects.keys()]).toEqual([`backups/2026-11-02T052300Z/${MANIFEST}`]);
});

it('lets content that expires go with the oldest backup kept: the manual and the proven one too', async () => {
  const bucket = new Bucket();
  const day = (n: number) => `backups/2026-11-${String(n).padStart(2, '0')}T052300Z/`;
  for (let n = 1; n <= 4; n++)
    await bucket.put(day(n) + MANIFEST, '{}', { customMetadata: { trigger: n === 2 ? 'manual' : 'scheduled' } });
  const kept = () => [...bucket.objects.keys()].map((key) => key.slice(8, 18));
  // Days 1, 3, 4 and 5 are the four scheduled ones kept, and day 2's manual one is newer than the oldest of them.
  await applyRetention(bucket.bucket, day(5), { keep: 4, manual: false, pinned: day(1), expires: true });
  expect(kept()).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']);
  await applyRetention(bucket.bucket, day(5), { keep: 3, manual: false, pinned: day(1), expires: true });
  expect(kept()).toEqual(['2026-11-03', '2026-11-04']);
});

it('keeps the backup the newest passed restore drill proved after it leaves the newest BACKUP_KEEP', async () => {
  const { storage } = objectStorage(ROWID);
  const bucket = new Bucket();
  const day = (n: number) => `backups/2026-10-${String(n).padStart(2, '0')}T052300Z/`;
  for (let n = 1; n <= BACKUP_KEEP + 1; n++) await bucket.put(day(n) + MANIFEST, '{}');
  const proven: DrillRecord = {
    since: NOW,
    running: null,
    last: { started_at: NOW, finished_at: NOW, backup: day(5), code: 'verification_failed', rows: 0 },
    last_passed_at: NOW,
    passed_backup: day(1),
  };
  storage.kv.put(DRILL_KEY, proven);
  await runJob(sqlBackup(rowidConfig), storage, bucket, NOW);
  const left = new Set(
    [...bucket.objects.keys()].filter((key) => key !== LATEST).map((key) => key.slice(0, key.indexOf('/', 8) + 1)),
  );
  // The new backup and the newest BACKUP_KEEP - 1 older ones stay; of the two older, the proven one stays too.
  expect(left.has(day(1))).toBe(true);
  expect(left.has(day(2))).toBe(false);
  expect(left.size).toBe(BACKUP_KEEP + 1);
});

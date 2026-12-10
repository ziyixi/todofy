/**
 * The shared backup job (src/write.ts) over node:sqlite and a bucket in memory: the layout and manifest bytes the apps
 * always wrote, bounded steps, rowid and key order, the KV family, manual jobs, failures and retention. Each app's own
 * tests pin its tables and schedule. Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import {
  applyRetention, BACKUP_CONTINUE_MS, BACKUP_ERROR_RETRY_MS, BACKUP_FAILED_RETRY_MS, BACKUP_KEY, BACKUP_MAX_FAILED_JOBS,
  BACKUP_STALE_MS, BACKUP_STEP_BYTES, backupOps, type BackupState, type BackupStorage, LATEST, MANIFEST, nextDaily,
  partKey, rowLine, sqlBackup, type SqlBackupConfig, storePart, timestamp,
} from '../src/index.ts';

const NOW = Date.UTC(2026, 10, 28, 5, 23, 0);
const PREFIX = 'backups/2026-11-28T052300Z/';

/** A cursor as SqlStorage answers it: toArray, one, raw and iteration; blobs as ArrayBuffer, as workerd gives them. */
function cursor(names: string[], rows: unknown[][]) {
  const objects = rows.map((row) => Object.fromEntries(names.map((name, index) => [name, row[index]])));
  return {
    toArray: () => objects,
    one: () => {
      if (objects.length !== 1) throw new Error('Expected exactly one result');
      return objects[0];
    },
    // Arrays straight from SQLite: `SELECT rowid, id` names both columns `id`.
    raw: () => rows,
    [Symbol.iterator]: () => objects[Symbol.iterator](),
  };
}
const workerdValue = (value: unknown) =>
  value instanceof Uint8Array ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value;

/** SqlStorage, KV and transactionSync of one object, over node:sqlite and a Map. */
function objectStorage(schema: string) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const values = bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)) as never[];
      const names = statement.columns().map((column) => column.name);
      if (names.length === 0) {
        statement.run(...values);
        return cursor([], []);
      }
      statement.setReturnArrays(true);
      return cursor(names, (statement.all(...values) as unknown as unknown[][]).map((row) => row.map(workerdValue)));
    },
  } as unknown as SqlStorage;
  const values = new Map<string, unknown>();
  const kv = {
    get: (key: string) => structuredClone(values.get(key)),
    put: (key: string, value: unknown) => void values.set(key, structuredClone(value)),
    delete: (key: string) => values.delete(key),
    list: ({ startAfter }: { startAfter?: string } = {}) => new Map([...values].filter(([key]) => startAfter === undefined || key > startAfter)
      .sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const storage = { sql, kv, transactionSync: <T>(run: () => T): T => run() } as unknown as BackupStorage;
  return { db, storage, values };
}

/** R2 as the job uses it: put with metadata, list with metadata and cursor, delete; `failPuts` rejects that many puts. */
class Bucket {
  readonly objects = new Map<string, { data: Uint8Array; meta: R2PutOptions | undefined }>();
  failPuts = 0;
  readonly lists: R2ListOptions[] = [];
  put(key: string, value: Uint8Array | string, options?: R2PutOptions) {
    if (this.failPuts > 0) {
      this.failPuts -= 1;
      return Promise.reject(new Error('synthetic R2 failure'));
    }
    this.objects.set(key, { data: typeof value === 'string' ? new TextEncoder().encode(value) : value, meta: options });
    return Promise.resolve({});
  }
  list(options: R2ListOptions) {
    this.lists.push(options);
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix ?? '')).sort();
    return Promise.resolve({ objects: keys.map((key) => ({ key,
      customMetadata: options.include?.includes('customMetadata') ? this.objects.get(key)?.meta?.customMetadata : undefined })),
    truncated: false });
  }
  delete(keys: string[]) {
    for (const key of keys) this.objects.delete(key);
    return Promise.resolve();
  }
  text(key: string): string {
    return new TextDecoder().decode(this.objects.get(key)?.data);
  }
  lines(key: string): unknown[] {
    const data = this.objects.get(key)?.data;
    return gunzipSync(data ?? new Uint8Array()).toString().trimEnd().split('\n').map((line) => JSON.parse(line));
  }
  get bucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

/** Runs steps from `now` until the job ends; answers the time after the last step. */
async function runJob(backup: ReturnType<typeof sqlBackup>, storage: BackupStorage, bucket: Bucket, now = NOW) {
  await backup.runBackup(storage, bucket.bucket, now);
  for (let step = 0; step < 50 && storage.kv.get<BackupState>(BACKUP_KEY)?.job; step++) {
    now = backup.backupStatus(storage, bucket.bucket).due;
    await backup.runBackup(storage, bucket.bucket, now);
  }
  return now;
}

const ROWID = `
  CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, data BLOB);
  CREATE TABLE derived (n INTEGER);
  CREATE TABLE op_runs (id TEXT, outcome TEXT);
  INSERT INTO items (name, data) VALUES ('a', NULL), ('b', x'00ff');
  INSERT INTO derived VALUES (1);
`;
const rowidConfig: SqlBackupConfig = {
  format: 'synthetic-backup-v1', schemaVersion: 3, runMinute: 5 * 60 + 23, excludedTables: ['derived'],
  excluded: { tables: ['derived'], kv: ['backup'] }, order: 'rowid', noDataRows: { op_runs: "outcome IS 'refused'" },
  kvSkip: ['backup'], manual: true,
};

it('formats times, daily starts, part keys and row lines as the apps did', () => {
  expect(timestamp(NOW + 456)).toBe('2026-11-28T05:23:00Z');
  expect(nextDaily(NOW - 1, 323)).toBe(NOW);
  expect(nextDaily(NOW, 323)).toBe(NOW + 86_400_000);
  expect(nextDaily(NOW - 60_000, 323, true)).toBe(NOW + 86_400_000);
  expect(partKey(PREFIX, 'tables/items', 7)).toBe(`${PREFIX}tables/items/00007.ndjson.gz`);
  expect(rowLine([1, 'x', null, new Uint8Array([0, 255]).buffer])).toBe('[1,"x",null,{"blob":"AP8="}]');
});

it('stores a part gzipped with its SHA-256 in the manifest entry and the metadata', async () => {
  const bucket = new Bucket();
  const part = await storePart(bucket.bucket, `${PREFIX}kv/00001.ndjson.gz`, ['["a",1]', '["b",2]']);
  const stored = bucket.objects.get(part.key);
  expect(part).toEqual({ key: `${PREFIX}kv/00001.ndjson.gz`, rows: 2, bytes: stored?.data.byteLength,
    sha256: createHash('sha256').update(stored?.data ?? new Uint8Array()).digest('hex') });
  expect(stored?.meta).toEqual({ httpMetadata: { contentType: 'application/gzip' }, customMetadata: { sha256: part.sha256 } });
  expect(bucket.lines(part.key)).toEqual([['a', 1], ['b', 2]]);
});

it('writes every table but the excluded ones by rowid, the KV family and a manual-aware manifest', async () => {
  const { storage, values } = objectStorage(ROWID);
  values.set('setting', { on: true });
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const end = await runJob(backup, storage, bucket);
  const manifest = bucket.text(PREFIX + MANIFEST);
  const items = bucket.objects.get(`${PREFIX}tables/items/00001.ndjson.gz`);
  const kv = bucket.objects.get(`${PREFIX}kv/00001.ndjson.gz`);
  const sha = (data: Uint8Array | undefined) => createHash('sha256').update(data ?? new Uint8Array()).digest('hex');
  // The manifest's bytes: field order, one-space indent and every value as the apps always wrote them.
  expect(manifest).toBe(JSON.stringify({
    format: 'synthetic-backup-v1', started_at: '2026-11-28T05:23:00Z', created_at: timestamp(end), schema_version: 3,
    trigger: 'scheduled',
    tables: [
      { name: 'items', sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, data BLOB)',
        columns: ['rowid', 'id', 'name', 'data'], max_rowid: 2, sequence: 2, rows: 2, bytes: items?.data.byteLength,
        parts: [{ key: `${PREFIX}tables/items/00001.ndjson.gz`, rows: 2, bytes: items?.data.byteLength, sha256: sha(items?.data) }] },
      { name: 'op_runs', sql: 'CREATE TABLE op_runs (id TEXT, outcome TEXT)', columns: ['rowid', 'id', 'outcome'], max_rowid: 0,
        sequence: null, rows: 0, bytes: 0, parts: [] },
    ],
    kv: { rows: 1, bytes: kv?.data.byteLength, parts: [{ key: `${PREFIX}kv/00001.ndjson.gz`, rows: 1, bytes: kv?.data.byteLength, sha256: sha(kv?.data) }] },
    excluded: { tables: ['derived'], kv: ['backup'] },
  }, null, 1));
  expect(bucket.lines(`${PREFIX}tables/items/00001.ndjson.gz`)).toEqual([[1, 1, 'a', null], [2, 2, 'b', { blob: 'AP8=' }]]);
  expect(bucket.lines(`${PREFIX}kv/00001.ndjson.gz`)).toEqual([['setting', { on: true }]]);
  expect(bucket.objects.get(PREFIX + MANIFEST)?.meta?.customMetadata).toEqual({ trigger: 'scheduled' });
  expect(JSON.parse(bucket.text(LATEST))).toEqual({ key: PREFIX });
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  expect(state).toMatchObject({ status: 'ok', last_backup_at: end, last_key: PREFIX, failed_jobs: 0, job: null, since: NOW,
    next_run: NOW + 86_400_000 });
});

it('reads by primary key with row filters, without the KV family or the manual trigger', async () => {
  const { storage } = objectStorage(`
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE usage (day TEXT, ns TEXT, n INTEGER, PRIMARY KEY (day, ns)) WITHOUT ROWID;
    INSERT INTO metadata VALUES ('secret', 's'), ('kept', 'k');
    INSERT INTO usage VALUES ('2026-11-02', 'b', 2), ('2026-11-01', 'a', 1);
  `);
  const backup = sqlBackup({ format: 'keyed-backup-v1', schemaVersion: 1, runMinute: 0, excludedTables: [],
    excluded: { tables: [], metadata_keys: ['secret'] }, order: 'key', rowFilters: { metadata: "key NOT IN ('secret')" } });
  const bucket = new Bucket();
  await runJob(backup, storage, bucket, NOW);
  const prefix = `backups/${timestamp(NOW).replaceAll(':', '')}/`;
  const manifest = JSON.parse(bucket.text(prefix + MANIFEST));
  expect(Object.keys(manifest)).toEqual(['format', 'started_at', 'created_at', 'schema_version', 'tables', 'excluded']);
  expect(manifest.tables.map((table: Record<string, unknown>) => Object.keys(table))).toEqual(
    [['name', 'sql', 'columns', 'key', 'rows', 'bytes', 'parts'], ['name', 'sql', 'columns', 'key', 'rows', 'bytes', 'parts']]);
  expect(manifest.tables.map((table: { key: string[]; rows: number }) => [table.key, table.rows])).toEqual([[['key'], 1], [['day', 'ns'], 2]]);
  expect(bucket.lines(`${prefix}tables/metadata/00001.ndjson.gz`)).toEqual([['kept', 'k']]);
  expect(bucket.lines(`${prefix}tables/usage/00001.ndjson.gz`)).toEqual([['2026-11-01', 'a', 1], ['2026-11-02', 'b', 2]]);
  expect(bucket.objects.get(prefix + MANIFEST)?.meta).toEqual({ httpMetadata: { contentType: 'application/json' } });
  expect(bucket.lists[0]?.include).toBeUndefined();
});

it('splits a store larger than a step into parts, by rowid up to the planned max', async () => {
  const { storage, db } = objectStorage('CREATE TABLE big (id INTEGER PRIMARY KEY, pad TEXT);');
  const pad = 'x'.repeat(1 << 20);
  for (let id = 1; id <= 9; id++) db.prepare('INSERT INTO big VALUES (?, ?)').run(id, pad);
  const backup = sqlBackup({ format: 'synthetic-backup-v1', schemaVersion: 1, runMinute: 323, excludedTables: [], excluded: {}, order: 'rowid' });
  const bucket = new Bucket();
  await backup.runBackup(storage, bucket.bucket, NOW);
  // Rows written after the plan are past max_rowid and wait for the next backup.
  db.prepare('INSERT INTO big VALUES (?, ?)').run(10, 'late');
  await runJob(backup, storage, bucket, NOW + BACKUP_CONTINUE_MS);
  const [table] = JSON.parse(bucket.text(PREFIX + MANIFEST)).tables;
  expect(table.max_rowid).toBe(9);
  expect(table.rows).toBe(9);
  // A step reads until BACKUP_STEP_BYTES of row JSON: four 1 MiB rows, then the next step.
  expect(BACKUP_STEP_BYTES).toBe(4 << 20);
  expect(table.parts.map((part: { rows: number }) => part.rows)).toEqual([4, 4, 1]);
});

it('writes nothing for an empty store, and its no-data rows do not count', async () => {
  const { storage, db } = objectStorage(ROWID);
  db.exec("DELETE FROM items; INSERT INTO op_runs VALUES ('r', 'refused');");
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  expect(backup.storeIsEmpty(storage.sql)).toBe(true);
  await backup.runBackup(storage, bucket.bucket, NOW);
  expect(bucket.objects.size).toBe(0);
  expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({ job: null, next_run: NOW + 86_400_000 });
  backup.deleteNoDataRows(storage.sql);
  expect(db.prepare('SELECT count(*) AS n FROM op_runs').get()).toEqual({ n: 0 });
});

it('fails a job after three failed steps and retries it later, then at the next daily start', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  let now = NOW;
  for (let job = 1; job <= BACKUP_MAX_FAILED_JOBS; job++) {
    bucket.failPuts = 3;
    for (let step = 0; step < 3; step++) {
      await backup.runBackup(storage, bucket.bucket, now);
      now = backup.backupStatus(storage, bucket.bucket).due;
    }
    expect(storage.kv.get<BackupState>(BACKUP_KEY)).toMatchObject({ status: 'failed', error_code: 'storage_error', failed_jobs: job, job: null });
  }
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  expect(state?.next_run).toBe(nextDaily(NOW + 2 * (BACKUP_FAILED_RETRY_MS + 2 * BACKUP_ERROR_RETRY_MS) + 2 * BACKUP_ERROR_RETRY_MS, 323));
  expect(log.mock.calls.map(([line]) => JSON.parse(String(line)).backup).filter((fields) => 'failed' in fields))
    .toEqual(Array(3).fill({ failed: 'storage_error', prefix: expect.stringMatching(/^backups\//), trigger: 'scheduled' }));
  expect(backupOps(backup.backupStatus(storage, bucket.bucket).facts, NOW + BACKUP_STALE_MS + 1, { critical: 'c', warning: 'w' }).signals)
    .toEqual([{ code: 'backup_stale', severity: 'c', metrics: { has_backup: 0 } }, { code: 'backup_failed', severity: 'w', metrics: {} }]);
});

it('runs a manual job without moving the schedule and reports its end in the step that stores it', async () => {
  const { storage } = objectStorage(ROWID);
  const backup = sqlBackup(rowidConfig);
  const bucket = new Bucket();
  await runJob(backup, storage, bucket);
  const scheduled = storage.kv.get<BackupState>(BACKUP_KEY);
  const later = NOW + 3_600_000;
  backup.startManual(storage, 'run-1', later);
  expect(() => backup.startManual(storage, 'run-2', later)).toThrow('backup_busy');
  expect(backup.manualProgress(storage, 'run-1')).toBe('queued');
  const ended = vi.fn();
  let now = later;
  for (let step = 0; step < 10 && storage.kv.get<BackupState>(BACKUP_KEY)?.job; step++) {
    await backup.runBackup(storage, bucket.bucket, now, ended);
    now += BACKUP_CONTINUE_MS;
  }
  expect(ended).toHaveBeenCalledOnce();
  expect(ended.mock.calls[0]?.[0]).toMatchObject({ runId: 'run-1', succeeded: true, code: null, counters: { rows: 2, parts: 1 } });
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  expect(state).toMatchObject({ next_run: scheduled?.next_run, failed_jobs: 0, last_key: 'backups/2026-11-28T062300Z/' });
  expect(bucket.objects.get(`backups/2026-11-28T062300Z/${MANIFEST}`)?.meta?.customMetadata).toEqual({ trigger: 'manual' });
});

it('keeps the newest scheduled backups and the newest manual one, and deletes older incomplete prefixes', async () => {
  const bucket = new Bucket();
  const day = (n: number) => `backups/2026-11-${String(n).padStart(2, '0')}T052300Z/`;
  for (let n = 1; n <= 5; n++) {
    await bucket.put(day(n) + MANIFEST, '{}', { customMetadata: { trigger: n === 2 || n === 3 ? 'manual' : 'scheduled' } });
    await bucket.put(`${day(n)}tables/a/00001.ndjson.gz`, 'x');
  }
  await bucket.put(`${day(6)}tables/a/00001.ndjson.gz`, 'incomplete');
  await applyRetention(bucket.bucket, day(7), 2, false);
  expect([...bucket.objects.keys()].map((key) => key.slice(8, 18)).filter((v, i, all) => all.indexOf(v) === i))
    .toEqual(['2026-11-03', '2026-11-05']);
  const plain = new Bucket();
  for (let n = 1; n <= 3; n++) await plain.put(day(n) + MANIFEST, '{}', { customMetadata: { trigger: 'manual' } });
  await applyRetention(plain.bucket, day(4), 2);
  // Without manual backups the metadata is never read: only the newest keep - 1 complete ones stay beside `current`.
  expect([...plain.objects.keys()]).toEqual([day(3) + MANIFEST]);
  expect(plain.lists[0]?.include).toBeUndefined();
});

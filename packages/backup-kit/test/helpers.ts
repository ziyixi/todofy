/**
 * Fakes for the kit's tests: one Durable Object's SqlStorage, KV and transactionSync over node:sqlite and a Map, a D1
 * database over node:sqlite, and an R2 bucket in memory, as the backup, its check, its copy and the restore use them.
 * Synthetic values only.
 */
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { type Job, ScheduledJob } from '@ziyixi/worker-jobs';
import { BACKUP_KEY, type BackupClock, type BackupJob, type BackupState, type BackupStorage } from '../src/index.ts';

export const NOW = Date.UTC(2026, 10, 28, 5, 23, 0);
export const PREFIX = 'backups/2026-11-28T052300Z/';
/** The apps' declaration, on the clock they use. */
export const DAILY: Job = {
  id: 'synthetic-backup',
  schedule: '23 5 * * *',
  timeZone: 'Etc/UTC',
  catchUp: 'latest',
  timeoutMinutes: 120,
  giveUpHours: 20,
};
export const clock: BackupClock = (kv) => new ScheduledJob(DAILY, kv);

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
export function objectStorage(schema: string) {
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
      return cursor(
        names,
        (statement.all(...values) as unknown as unknown[][]).map((row) => row.map(workerdValue)),
      );
    },
  } as unknown as SqlStorage;
  const values = new Map<string, unknown>();
  const kv = {
    get: (key: string) => structuredClone(values.get(key)),
    put: (key: string, value: unknown) => void values.set(key, structuredClone(value)),
    delete: (key: string) => values.delete(key),
    list: ({ startAfter }: { startAfter?: string } = {}) =>
      new Map(
        [...values]
          .filter(([key]) => startAfter === undefined || key > startAfter)
          .sort(([a], [b]) => (a < b ? -1 : 1)),
      ),
  };
  /** One transaction over both, as an object has: what throws leaves neither rows nor keys. */
  const transactionSync = <T>(run: () => T): T => {
    const before = new Map(values);
    db.exec('SAVEPOINT object');
    try {
      return run();
    } catch (error) {
      db.exec('ROLLBACK TO object');
      values.clear();
      for (const [key, value] of before) values.set(key, value);
      throw error;
    } finally {
      db.exec('RELEASE object');
    }
  };
  const storage = { sql, kv, transactionSync } as unknown as BackupStorage;
  return { db, storage, values };
}

/**
 * R2 as the job and the restore use it: put with metadata, get, list with metadata, folders and pages of `pageSize`
 * entries, delete; `failPuts` rejects that many puts.
 */
export class Bucket {
  readonly objects = new Map<string, { data: Uint8Array; meta: R2PutOptions | undefined }>();
  failPuts = 0;
  readonly lists: R2ListOptions[] = [];
  put(key: string, value: Uint8Array | ArrayBuffer | string, options?: R2PutOptions) {
    if (this.failPuts > 0) {
      this.failPuts -= 1;
      return Promise.reject(new Error('synthetic R2 failure'));
    }
    const data = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, { data, meta: options });
    return Promise.resolve({});
  }
  /** `failGets` rejects that many reads, and `away` every one while it is set. */
  failGets = 0;
  away = false;
  readonly gets: string[] = [];
  get(key: string) {
    this.gets.push(key);
    if (this.away || this.failGets > 0) {
      if (!this.away) this.failGets -= 1;
      return Promise.reject(new Error('synthetic R2 failure'));
    }
    const { data, meta } = this.objects.get(key) ?? {};
    if (!data) return Promise.resolve(null);
    const text = () => new TextDecoder().decode(data);
    return Promise.resolve({
      key,
      size: data.byteLength,
      etag: key,
      httpMetadata: meta?.httpMetadata,
      body: new Blob([data.slice()]).stream(),
      text: () => Promise.resolve(text()),
      json: () => Promise.resolve(JSON.parse(text()) as unknown),
      arrayBuffer: () => Promise.resolve(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
    });
  }
  head(key: string) {
    const data = this.objects.get(key)?.data;
    return Promise.resolve(data ? { key, size: data.byteLength, etag: key } : null);
  }
  /** R2 answers at most 1000 objects and folders a call. */
  pageSize = 1000;
  list(options: R2ListOptions) {
    this.lists.push(options);
    const prefix = options.prefix ?? '';
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const folder = (key: string) => `${prefix}${key.slice(prefix.length).split('/')[0] ?? ''}/`;
    const entries = options.delimiter === undefined ? keys : [...new Set(keys.map(folder))];
    const from = Number(options.cursor ?? 0);
    const to = from + Math.min(options.limit ?? 1000, this.pageSize);
    const page = entries.slice(from, to);
    return Promise.resolve({
      delimitedPrefixes: options.delimiter === undefined ? [] : page,
      objects: (options.delimiter === undefined ? page : []).map((key) => ({
        key,
        size: this.objects.get(key)?.data.byteLength,
        customMetadata: options.include?.includes('customMetadata')
          ? this.objects.get(key)?.meta?.customMetadata
          : undefined,
      })),
      ...(to < entries.length ? { truncated: true, cursor: String(to) } : { truncated: false }),
    });
  }
  delete(keys: string[]) {
    // R2 takes at most 1000 keys a call.
    if (keys.length > 1000) return Promise.reject(new Error('synthetic R2 limit'));
    for (const key of keys) this.objects.delete(key);
    return Promise.resolve();
  }
  text(key: string): string {
    return new TextDecoder().decode(this.objects.get(key)?.data);
  }
  lines(key: string): unknown[] {
    const data = this.objects.get(key)?.data;
    return gunzipSync(data ?? new Uint8Array())
      .toString()
      .trimEnd()
      .split('\n')
      .map((line): unknown => JSON.parse(line));
  }
  get bucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

/** D1's prepare, bind, all, first and batch over node:sqlite; `fail` rejects that many reads. */
export function database(schema: string) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO d1_migrations(name) VALUES ('0001_init.sql'), ('0002_notes.sql'); ${schema}`);
  const control = { fail: 0, queries: 0, silent: null as RegExp | null };
  const read = (query: string, values: unknown[]) => {
    control.queries += 1;
    if (control.silent?.test(query)) return new Promise<never>(() => undefined);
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
  const batch = (statements: { all: () => Promise<unknown> }[]) => Promise.all(statements.map((each) => each.all()));
  return { db, control, d1: { prepare: statement, batch } as unknown as D1Database };
}

/** Runs steps from `now` until the job ends; answers the time after the last step. */
export async function runJob(backup: BackupJob, storage: BackupStorage, bucket: Bucket, now = NOW) {
  await backup.runBackup(storage, bucket.bucket, now);
  for (let step = 0; step < 50 && storage.kv.get<BackupState>(BACKUP_KEY)?.job; step++) {
    now = backup.backupStatus(storage, bucket.bucket).due;
    await backup.runBackup(storage, bucket.bucket, now);
  }
  return now;
}

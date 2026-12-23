/**
 * Node stand-ins for the backup's storage and bucket (src/backup.ts, src/restore.ts), copied from Home's: StorageState's
 * SQL on node:sqlite (its tables made by the real Store, Quota, daily writes, op ledger and cleanup) with a KV map and savepoint
 * transactions, and an R2 bucket in memory that can fail chosen calls. Synthetic rows and credentials only.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { expect } from 'vitest';
import {
  BACKUP_KEY,
  backupStatus,
  runBackup,
  type BackupPart,
  type BackupState,
  type BackupStorage,
} from '../src/backup.ts';
import { Cleanup } from '../src/cleanup.ts';
import { FIXED_NAMESPACES } from '../src/fixed-clients.ts';
import { OpRunStore } from '../src/op-runs.ts';
import { Quota } from '../src/quota.ts';
import { Store } from '../src/store.ts';
import { WriteDays } from '../src/write-days.ts';

export interface StateStore {
  readonly database: DatabaseSync;
  readonly storage: BackupStorage;
  readonly kv: Map<string, unknown>;
  readonly store: Store;
  readonly quota: Quota;
  readonly writes: WriteDays;
}

/** Blobs as ArrayBuffer, as SqlStorage gives them. */
function cell(value: unknown): unknown {
  return value instanceof Uint8Array
    ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    : value;
}

/** A SqlStorage cursor: rows as objects, or by position with raw(). */
function cursor(rows: Record<string, unknown>[], raw: () => unknown[][] = () => []) {
  return {
    toArray: () => rows,
    one: () => rows[0] ?? {},
    raw: () => raw()[Symbol.iterator](),
    [Symbol.iterator]: () => rows[Symbol.iterator](),
    rowsRead: rows.length,
  };
}

const stores: StateStore[] = [];

/**
 * A new StorageState: every table its constructor makes, Cloudflare's own KV table (which a backup leaves out) and the
 * object's own cursor-signing key; closed by closeStores.
 */
export function stateStore(): StateStore {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)');
  const kv = new Map<string, unknown>();
  const sql = {
    exec(query: string, ...bindings: SqlStorageValue[]) {
      const values = bindings.map((value) =>
        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
      ) as SQLInputValue[];
      const statement = database.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query) || /\bRETURNING\b/i.test(query)) {
        const rows = (statement.all(...values) as Record<string, unknown>[]).map((row) =>
          Object.fromEntries(Object.entries(row).map(([key, value]) => [key, cell(value)])),
        );
        return cursor(rows, () => {
          const positional = database.prepare(query);
          positional.setReturnArrays(true);
          return (positional.all(...values) as unknown as unknown[][]).map((row) => row.map(cell));
        });
      }
      statement.run(...values);
      return cursor([]);
    },
  } as unknown as SqlStorage;
  const kvStorage = {
    get: (key: string) => structuredClone(kv.get(key)),
    put: (key: string, value: unknown) => {
      kv.set(key, structuredClone(value));
    },
    delete: (key: string) => kv.delete(key),
    list: () => new Map(kv),
  } as unknown as DurableObjectStorage['kv'];
  let transaction = 0;
  const storage: BackupStorage = {
    sql,
    kv: kvStorage,
    transactionSync<T>(action: () => T): T {
      const savepoint = `backup_test_${String(++transaction)}`;
      const snapshot = new Map(kv);
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = action();
        database.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        database.exec(`ROLLBACK TO ${savepoint}`);
        database.exec(`RELEASE ${savepoint}`);
        kv.clear();
        for (const [key, value] of snapshot) kv.set(key, value);
        throw error;
      }
    },
  };
  const store = new Store(sql);
  const quota = new Quota(sql, store);
  const writes = new WriteDays(sql, store, FIXED_NAMESPACES);
  new OpRunStore(storage, {});
  new Cleanup(storage);
  store.set('cursor_key', createHash('sha256').update(String(stores.length)).digest('hex'));
  const created = { database, storage, kv, store, quota, writes };
  stores.push(created);
  return created;
}

export function closeStores(): void {
  for (const store of stores.splice(0)) store.database.close();
}

/** Every table's rows by name, in primary-key order (SQLite's own and Cloudflare's left out). */
export function dump(database: DatabaseSync): Record<string, unknown[][]> {
  const out: Record<string, unknown[][]> = {};
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name",
    )
    .all() as { name: string }[];
  for (const { name } of tables) {
    const key = (database.prepare(`PRAGMA table_info("${name}")`).all() as { name: string; pk: number }[])
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => `"${column.name}"`)
      .join(',');
    const statement = database.prepare(`SELECT * FROM "${name}" ORDER BY ${key}`);
    statement.setReturnArrays(true);
    out[name] = statement.all() as unknown as unknown[][];
  }
  return out;
}

/** `seed`'s usage rows and their padding for about 6 MB: more than a backup's or a restore's step takes. */
const STEPS: readonly [rows: number, padding: number] = [3000, 2000];

/**
 * Every StorageState table with synthetic rows: `usage_daily` (WITHOUT ROWID), by default big enough that a job takes
 * more than one step (its outcome padded), text with quotes, newlines and CJK, NULLs, and the metadata a backup leaves
 * out: the Dropbox connection with its refresh token and a pending authorization (the cursor-signing key is the store's
 * own).
 */
export function seed(
  target: StateStore,
  usageRows?: number,
  options?: { readonly at?: number; readonly clients?: number },
): void {
  const { store, quota, database } = target;
  const at = options?.at ?? Date.parse('2026-11-20T00:00:00Z');
  store.set('connection', {
    appKey: 'syntheticappkey',
    refreshToken: 'synthetic-private-refresh',
    generation: 'synthetic',
    connectTime: at,
  });
  store.set('pending', {
    state: 'synthetic-state',
    verifier: 'synthetic-private-verifier',
    appKey: 'syntheticappkey',
    redirectUri: 'https://storage.example.test/cb',
    expires: at,
  });
  store.set('app_key', 'syntheticappkey');
  store.set('provider_error', { reason: 'UNAVAILABLE', time: at });
  store.set('last_success', at + 1);
  store.set('object_scan', {
    id: 'synthetic-scan',
    state: 'succeeded',
    start: at,
    update: at + 60_000,
    end: at + 60_000,
    cursor: 'synthetic-cursor',
    pages: 2,
    runs: 1,
    retries: 0,
    reason: '',
    objects: 3,
    bytes: 4096,
    namespaces: [
      {
        name: 'home',
        objects: 3,
        bytes: 4096,
        recentObjects: 0,
        recentBytes: 0,
        folders: [{ name: '', objects: 3, bytes: 4096, recentObjects: 0, recentBytes: 0 }],
      },
    ],
  });
  for (const [index, namespace] of ['sample', 'home', 'tasks'].entries()) {
    store.addClient({
      id: `00000000-0000-4000-8000-00000000000${String(index + 1)}`,
      label: `Synthetic “${namespace}” 汉字`,
      namespace,
      access: 2,
      token_sha256: String(index).repeat(64),
      create_time: at,
      revoked: 0,
      last_use_time: index === 0 ? 0 : at,
      update_keys: '[]',
    });
  }
  const usage =
    database.prepare(`INSERT INTO usage_daily(day,client_id,operation,outcome,requests,objects,upload_bytes,download_bytes,max_batch)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const operations = ['stat', 'list', 'get', 'head', 'put', 'batch_create'];
  const clients = options?.clients ?? 10;
  const perDay = clients * operations.length;
  const [rows, padding] = usageRows === undefined ? STEPS : [usageRows, 0];
  for (let index = 0; index < rows; index++) {
    const day = new Date(at - Math.floor(index / perDay) * 86_400_000).toISOString().slice(0, 10);
    // Within a day, each row is one credential and operation.
    usage.run(
      day,
      `00000000-0000-4000-8000-0000000${String(index % clients).padStart(5, '0')}`,
      operations[Math.floor((index % perDay) / clients)] ?? 'stat',
      (index % 7 === 0 ? 'failed' : 'ok') + ' '.repeat(padding),
      index,
      index % 3,
      index * 10,
      index * 20,
      index % 33,
    );
  }
  database
    .prepare(
      'INSERT INTO recent_failures(slot,time,client_id,operation,reason,http_status,retry_after) VALUES (?,?,?,?,?,?,?)',
    )
    .run(0, at, '00000000-0000-4000-8000-000000000001', 'put', 'INSUFFICIENT_SPACE', 507, 0);
  quota.setTier('sample', 'a');
  quota.add('sample', 123_456_789);
  quota.add('home', 4096);
  quota.setLimit(400 * 10 ** 9);
  database
    .prepare(
      `INSERT INTO op_runs(run_id,input,op,day,started_at,ref,outcome,code,finished_at,counters) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      'op-2026-11-20-synthetic',
      '{}',
      'scan_sizes',
      '2026-11-20',
      at,
      'synthetic-scan',
      'succeeded',
      null,
      at + 1,
      '{"objects":3}',
    );
}

export interface MemoryObject {
  readonly data: Uint8Array;
  readonly customMetadata: Record<string, string>;
}

/** An R2 bucket in memory: put, get, list (prefix, limit, cursor) and delete, each counted; `fail` makes calls throw. */
export class MemoryBucket {
  readonly objects = new Map<string, MemoryObject>();
  /** Calls made, by method. */
  readonly calls: Record<'put' | 'get' | 'list' | 'delete', number> = { put: 0, get: 0, list: 0, delete: 0 };
  /** Calls of each method to let through, then the number to fail. */
  private readonly failures: Partial<Record<'put' | 'get', { after: number; count: number }>> = {};

  fail(method: 'put' | 'get', count: number, after = 0): void {
    this.failures[method] = { after, count };
  }

  private check(method: 'put' | 'get'): void {
    this.calls[method]++;
    const failure = this.failures[method];
    if (failure === undefined) return;
    if (failure.after > 0) {
      failure.after--;
      return;
    }
    if (failure.count > 0) {
      failure.count--;
      throw new Error(`Synthetic R2 ${method} failure`);
    }
  }

  put(key: string, value: Uint8Array | string, options?: R2PutOptions): Promise<null> {
    this.check('put');
    const data = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, { data, customMetadata: { ...options?.customMetadata } });
    return Promise.resolve(null);
  }

  get(key: string): Promise<R2ObjectBody | null> {
    this.check('get');
    const object = this.objects.get(key);
    if (object === undefined) return Promise.resolve(null);
    const bytes = object.data;
    return Promise.resolve({
      size: bytes.byteLength,
      body: new Blob([bytes]).stream(),
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
      arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(bytes)) as unknown),
      customMetadata: object.customMetadata,
    } as unknown as R2ObjectBody);
  }

  head(key: string): Promise<R2Object | null> {
    const object = this.objects.get(key);
    return Promise.resolve(
      object === undefined ? null : ({ key, size: object.data.byteLength } as unknown as R2Object),
    );
  }

  readonly listedPrefixes: string[] = [];

  list(options: R2ListOptions = {}): Promise<R2Objects> {
    this.calls.list++;
    this.listedPrefixes.push(options.prefix ?? '');
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix ?? '')).sort();
    const start = options.cursor === undefined ? 0 : Number(options.cursor);
    const limit = options.limit ?? 1000;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return Promise.resolve({
      objects: page.map((key) => {
        const object = this.objects.get(key);
        return {
          key,
          size: object?.data.byteLength,
          customMetadata: options.include?.includes('customMetadata') ? object?.customMetadata : undefined,
        };
      }),
      delimitedPrefixes: [],
      truncated,
      ...(truncated ? { cursor: String(start + limit) } : {}),
    } as unknown as R2Objects);
  }

  delete(keys: string | string[]): Promise<void> {
    this.calls.delete++;
    for (const key of typeof keys === 'string' ? [keys] : keys) this.objects.delete(key);
    return Promise.resolve();
  }

  /** As the binding's type. */
  get bucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

export interface Manifest {
  format: string;
  started_at: string;
  created_at: string;
  schema_version: number;
  tables: {
    name: string;
    sql: string;
    columns: string[];
    key: string[];
    rows: number;
    bytes: number;
    parts: BackupPart[];
  }[];
  excluded: { tables: string[]; metadata_keys: string[] };
}

/** A part's lines, checked against its SHA-256 (computed and in its metadata) and row count. */
export function partLines(bucket: MemoryBucket, part: Pick<BackupPart, 'key' | 'rows' | 'sha256'>): string[] {
  const object = bucket.objects.get(part.key);
  if (!object) throw new Error(`Missing ${part.key}`);
  expect(createHash('sha256').update(object.data).digest('hex'), part.key).toBe(part.sha256);
  expect(object.customMetadata.sha256).toBe(part.sha256);
  const lines = new TextDecoder().decode(gunzipSync(object.data)).split('\n').filter(Boolean);
  expect(lines, part.key).toHaveLength(part.rows);
  return lines;
}

// The caller names the object's type, as the backup wrote it.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function json<T>(bucket: MemoryBucket, key: string): T {
  const object = bucket.objects.get(key);
  if (!object) throw new Error(`Missing ${key}`);
  return JSON.parse(new TextDecoder().decode(object.data)) as T;
}

/** A backup's rows by table, as the parts hold them. */
export function backupRows(bucket: MemoryBucket, manifest: Manifest): Record<string, unknown[]> {
  return Object.fromEntries(
    manifest.tables.map((table) => [
      table.name,
      table.parts.flatMap((part) => partLines(bucket, part).map((line) => JSON.parse(line) as unknown)),
    ]),
  );
}

export interface Step {
  state: BackupState | undefined;
  due: number;
  at: number;
}

/** One runBackup at `at`, with the state it left and when the next step is due. */
export async function backupStep(store: StateStore, bucket: MemoryBucket, at: number): Promise<Step> {
  await runBackup(store.storage, bucket.bucket, at);
  return {
    state: store.storage.kv.get<BackupState>(BACKUP_KEY),
    due: backupStatus(store.storage, bucket.bucket).due,
    at,
  };
}

/** Runs a job from `now` to its end, each step when the previous one said. */
export async function backupJob(store: StateStore, bucket: MemoryBucket, now: number): Promise<Step[]> {
  const steps: Step[] = [];
  for (let index = 0, at = now; index < 20; index++) {
    const next = await backupStep(store, bucket, at);
    steps.push(next);
    if (!next.state?.job) return steps;
    at = next.due;
  }
  throw new Error('The job did not end');
}

/**
 * Node stand-ins for the backup's storage and bucket (src/backup.ts, src/restore.ts): HomeState's SQL on node:sqlite with
 * a KV map and savepoint transactions, and an R2 bucket in memory that can fail chosen calls. Synthetic rows only.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { expect } from 'vitest';
import { BACKUP_KEY, type BackupPart, type BackupState, type BackupStorage } from '@ziyixi/backup-kit';
import { backupJob as job } from '../src/backup.ts';
import { SCHEMA } from '../src/state.ts';

export interface SqliteStore {
  readonly database: DatabaseSync;
  readonly storage: BackupStorage;
  readonly kv: Map<string, unknown>;
}

/** Blobs as ArrayBuffer, as SqlStorage gives them. */
function cell(value: unknown): unknown {
  return value instanceof Uint8Array
    ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    : value;
}

/** A SqlStorage cursor: rows as objects, or by position with raw() (a rowid and its alias column both kept). */
function cursor(rows: Record<string, unknown>[], raw: () => unknown[][] = () => []) {
  return {
    toArray: () => rows,
    one: () => rows[0] ?? {},
    raw: () => raw()[Symbol.iterator](),
    [Symbol.iterator]: () => rows[Symbol.iterator](),
    rowsRead: rows.length,
  };
}

/** A store with these CREATE statements (HomeState's schema in the backup tests). */
export function sqliteStore(schema: readonly string[]): SqliteStore {
  const database = new DatabaseSync(':memory:');
  for (const statement of schema) database.exec(statement);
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
  return { database, storage, kv };
}

/** Every table's rows with their rowids, by name (blobs as their bytes). */
export function dump(database: DatabaseSync): Record<string, unknown[][]> {
  const out: Record<string, unknown[][]> = {};
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
    .all() as { name: string }[];
  for (const { name } of tables) {
    out[name] = (
      database.prepare(`SELECT rowid AS rowid, * FROM "${name}" ORDER BY rowid`).all() as Record<string, unknown>[]
    ).map((row) => Object.values(row).map((value) => (value instanceof Uint8Array ? [...value] : value)));
  }
  return out;
}

export interface MemoryObject {
  readonly data: Uint8Array;
  readonly customMetadata: Record<string, string>;
}

/** An R2 bucket in memory: put, get, head, list (prefix, limit, cursor) and delete, each counted; `fail` makes calls throw. */
export class MemoryBucket {
  readonly objects = new Map<string, MemoryObject>();
  /** Calls made, by method. */
  readonly calls: Record<'put' | 'get' | 'head' | 'list' | 'delete', number> = {
    put: 0,
    get: 0,
    head: 0,
    list: 0,
    delete: 0,
  };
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
      body: new Blob([bytes.slice()]).stream(),
      arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
      json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(bytes)) as unknown),
      customMetadata: object.customMetadata,
    } as unknown as R2ObjectBody);
  }

  head(key: string): Promise<R2Object | null> {
    this.calls.head++;
    const object = this.objects.get(key);
    return Promise.resolve(
      object === undefined
        ? null
        : ({ key, size: object.data.byteLength, customMetadata: object.customMetadata } as unknown as R2Object),
    );
  }

  list(options: R2ListOptions = {}): Promise<R2Objects> {
    this.calls.list++;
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

const stores: SqliteStore[] = [];

/** HomeState's schema (and `extra` tables) with Cloudflare's own KV table, which a backup leaves out; closed by closeStores. */
export function homeStore(extra: readonly string[] = []): SqliteStore {
  const store = sqliteStore([...SCHEMA, ...extra, 'CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)']);
  stores.push(store);
  return store;
}

export function closeStores(): void {
  for (const store of stores.splice(0)) store.database.close();
}

/**
 * Every HomeState table with synthetic rows: `canary_runs` big enough that a job takes more than one step, rowid gaps,
 * a row deleted and inserted again, text with quotes, newlines and CJK, NULLs, and a blob in a TEXT column. The
 * attention sequence's head is 7, as many as its occurrences; the inbox holds items M-3 and M-5 (its sequence is 5) and
 * two audit rows.
 */
export function seed(database: DatabaseSync, runs = 1200): void {
  const at = Date.parse('2026-11-20T00:00:00Z');
  const state = database.prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)');
  state.run('meta', JSON.stringify({ rev: 7, last_tick_at: at }), at);
  state.run('attention_sequence', '7', at);
  state.run(
    'status:mail-hero',
    JSON.stringify({ note: "Synthetic “quoted” it's 汉字\nline", pad: 'x'.repeat(60_000) }),
    at,
  );
  database
    .prepare(
      'INSERT INTO guard_applied (app, input, state, last_call_at, last_error, consecutive_failures) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('mail-hero', null, '{"level":"normal"}', at, new Uint8Array([0, 1, 255]), 0);
  const run =
    database.prepare(`INSERT INTO canary_runs (run_id, kind, day, phase, outcome, stage, code, event_id, created_at, queued_at,
    delivered_at, completed_at, finished_at, deadline_at, doc) VALUES (?, 'manual', '2026-11-20', 'done', 'ok', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (let index = 0; index < runs; index++) {
    run.run(
      `canary-manual-${String(index).padStart(5, '0')}`,
      `event-${String(index)}`,
      at + index,
      at + index,
      at + index,
      at + index,
      at + index,
      at + index + 7_200_000,
      JSON.stringify({ polls: index, note: `Synthetic “${String(index)}” 汉字\n`, pad: 'y'.repeat(3600) }),
    );
  }
  database.exec("DELETE FROM canary_runs WHERE run_id IN ('canary-manual-00002', 'canary-manual-00100')");
  database
    .prepare('INSERT INTO website_sync_requests (request_id, at, answer) VALUES (?, ?, ?)')
    .run('00000000-0000-4000-8000-000000000001', at, '{"state":"queued"}');
  for (const key of ['dashboard:tick_stale', 'mail-hero:delivery_failed', 'newsletter:newsletter_unknown'])
    database.prepare('INSERT INTO item_since (key, since) VALUES (?, ?)').run(key, at);
  database.exec("DELETE FROM item_since WHERE key = 'dashboard:tick_stale'");
  database.prepare('INSERT INTO item_since (key, since) VALUES (?, ?)').run('dashboard:tick_stale', at + 1);
  const item =
    database.prepare(`INSERT INTO ops_items (number, app, code, object, severity, state, etag, signature, active, first_seen,
    opened_at, critical_at, last_seen, state_at, attempts, evidence, plan, owner_note) VALUES (?, 'mail-hero', ?, '', 'critical', ?, ?, '[]', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  item.run(
    3,
    'backup_stale',
    'needs_owner',
    'i1-3',
    at,
    at,
    at,
    at,
    at,
    `[${String(at)}]`,
    '{"codes":[],"metrics":{"age_seconds":1},"times":{},"ids":{}}',
    JSON.stringify({ conclusion: { text: 'Synthetic “backup” 汉字', agent_authored: true } }),
    null,
  );
  item.run(
    5,
    'delivery_failed',
    'in_progress',
    'i1-5',
    at,
    at,
    at + 1,
    at,
    at,
    '[]',
    '{"codes":[],"metrics":{},"times":{},"ids":{}}',
    null,
    JSON.stringify({ text: 'Synthetic note\nline', at, relayed: true }),
  );
  const audit =
    database.prepare(`INSERT INTO ops_audit (at, via, lease_id, request_id, item, rule_id, op, params, result, verify)
    VALUES (?, ?, ?, ?, ?, NULL, ?, '{}', 'ok', ?)`);
  audit.run(at, 'ops', 'lease-1', null, 3, 'escalate', null);
  audit.run(at + 1, 'ops_owner', null, '00000000-0000-4000-8000-000000000002', 5, 'reject', null);
  for (let seq = 1; seq <= 7; seq++) {
    database
      .prepare(
        `INSERT INTO attention_occurrences (key, name, source, code, target, signature, etag, dismissed_at, occurrence_seq)
      VALUES (?, ?, 'newsletter', ?, '{"view":"ops"}', '[]', ?, ?, ?)`,
      )
      .run(
        `key-${String(seq)}`,
        `attentionItems/k${String(seq)}`,
        `code_${String(seq)}`,
        `a1-${String(seq)}`,
        seq % 2 ? null : at,
        seq,
      );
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
    max_rowid: number;
    sequence: number | null;
    rows: number;
    bytes: number;
    parts: BackupPart[];
  }[];
  excluded: { tables: string[] };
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

/** A dump's rows as a backup holds them: a blob as {"blob": base64}. */
export function asBackupRows(rows: unknown[][]): unknown[] {
  return rows.map((row) =>
    row.map((value) => (Array.isArray(value) ? { blob: btoa(String.fromCharCode(...(value as number[]))) } : value)),
  );
}

export interface Step {
  state: BackupState | undefined;
  due: number;
  at: number;
}

/** One step of the job at `at`, with the state it left and when the next step is due. */
export async function backupStep(store: SqliteStore, bucket: MemoryBucket, at: number): Promise<Step> {
  await job.runBackup(store.storage, bucket.bucket, at);
  return {
    state: store.storage.kv.get<BackupState>(BACKUP_KEY),
    due: job.backupStatus(store.storage, bucket.bucket).due,
    at,
  };
}

/** Runs a job from `now` to its end, each step when the previous one said. */
export async function backupJob(store: SqliteStore, bucket: MemoryBucket, now: number): Promise<Step[]> {
  const steps: Step[] = [];
  for (let index = 0, at = now; index < 20; index++) {
    const next = await backupStep(store, bucket, at);
    steps.push(next);
    if (!next.state?.job) return steps;
    at = next.due;
  }
  throw new Error('The job did not end');
}

/**
 * The restore of a backup (backup.ts; docs/backup.md) into this StorageState, from its own STORAGE_BACKUPS bucket, copied
 * from Personal MCP's (personal-mcp/worker/src/restore.ts) as Home's is. The owner starts it with RestoreBackup (owner.ts,
 * behind Access, Origin and CSRF like every owner write), and only into an empty store: a new object, which holds
 * nothing but its own cursor-signing key and rows that are no data (refused operation runs), which the start deletes.
 * Until it is done, StorageState refuses every other request (RESTORE_RUNNING), application requests and the Dropbox
 * callback included, Ops answers no operation run (`unavailable`), and its Alarm runs nothing else.
 *
 * One bounded step per Alarm, a second apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES of rows
 * from at most RESTORE_STEP_PARTS parts. Each part is read from R2 and checked against the manifest's SHA-256 and row
 * count, then its rows go in, are read back by their primary keys and compared byte for byte, and the cursor moves, all
 * in one transaction: a failed step repeats the part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail
 * the restore; the owner resumes it with the same call.
 *
 * The last step verifies every table's rows against the manifest and writes that to the status; then the store backs
 * itself up at once. The backup holds no Dropbox connection: the owner connects Dropbox again afterwards, and the
 * application keys, tiers, the quota, the counters and the newest scan are as the backup holds them.
 */
import {
  BACKUP_FORMAT, BACKUP_KEY, deleteNoDataRows, LATEST, MANIFEST, RESTORE_KEY, rowFilter, rowKey, rowLine, SCHEMA_VERSION, sha256Hex,
  storeIsEmpty, storeTables, tableRows, type BackupStorage, type StoreTable,
} from './backup.ts';

/** Row JSON a step loads (at least one part), from at most RESTORE_STEP_PARTS parts: R2 reads count as subrequests. */
export const RESTORE_STEP_BYTES = 4 << 20;
export const RESTORE_STEP_PARTS = 20;
export const RESTORE_CONTINUE_MS = 1000;
export const RESTORE_RETRY_MS = 30_000;
export const RESTORE_MAX_ERRORS = 3;
const PREFIX = /^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

interface Part { key: string; rows: number; sha256: string }
/** A table of the manifest. */
interface Table extends StoreTable { rows: number; parts: Part[] }
export interface Verification { name: string; expected: number; restored: number; ok: boolean }
export interface RestoreState {
  backup: string;
  phase: 'running' | 'done' | 'failed';
  started_at: number;
  finished_at: number | null;
  backup_created_at: number;
  schema_version: number;
  tables: Table[];
  /** The next part to load. */
  next: { table: number; part: number };
  /** Rows loaded and read back, by table. */
  loaded: Record<string, number>;
  errors: number;
  error_code: string;
  verification: Verification[] | null;
}

/** RestoreBackup's refusals; owner.ts maps each to its reason. */
export type RestoreRefusal = 'invalid_backup' | 'backup_not_found' | 'backup_unsupported' | 'store_not_empty' | 'restore_running';
export type StartedRestore = { readonly ok: true } | { readonly ok: false; readonly code: RestoreRefusal };

class RestoreFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'RestoreFailure';
    this.code = code;
  }
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ restore: fields }));
}

export function restoreState(storage: Pick<BackupStorage, 'kv'>): RestoreState | undefined {
  return storage.kv.get<RestoreState>(RESTORE_KEY);
}

/** A restore that has not finished, failed included: StorageState refuses other requests until it is done. */
export function restoreUnfinished(storage: Pick<BackupStorage, 'kv'>): boolean {
  const state = restoreState(storage);
  return state !== undefined && state.phase !== 'done';
}

/** Parts loaded and in the backup. */
export function restoreProgress(state: RestoreState): { readonly loaded: number; readonly total: number } {
  const total = state.tables.reduce((sum, table) => sum + table.parts.length, 0);
  const loaded = state.tables.slice(0, state.next.table).reduce((sum, table) => sum + table.parts.length, 0) + state.next.part;
  return { loaded: Math.min(loaded, total), total };
}

const refused = (code: RestoreRefusal): StartedRestore => ({ ok: false, code });

/** An unfinished restore: resumed for the same backup (or none named; a failed one runs again), refused for another. */
function resume(storage: BackupStorage, backup: string): StartedRestore | null {
  const current = restoreState(storage);
  if (!current || current.phase === 'done') return null;
  if (backup !== '' && current.backup !== backup) return refused('restore_running');
  if (current.phase === 'failed') storage.kv.put(RESTORE_KEY, { ...current, phase: 'running', errors: 0, error_code: '' });
  return { ok: true };
}

interface Manifest {
  format?: unknown;
  schema_version?: unknown;
  created_at?: unknown;
  tables?: { name?: unknown; columns?: unknown; key?: unknown; rows?: unknown; parts?: unknown }[];
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const part = (value: unknown): value is Part => typeof value === 'object' && value !== null
  && typeof (value as Part).key === 'string' && Number.isSafeInteger((value as Part).rows) && typeof (value as Part).sha256 === 'string';

/** The manifest's tables when this release has each with its primary key and columns; null otherwise. */
function manifestTables(manifest: Manifest, store: readonly StoreTable[], backup: string): Table[] | null {
  if (!Array.isArray(manifest.tables)) return null;
  const tables: Table[] = [];
  for (const table of manifest.tables) {
    const current = store.find((candidate) => candidate.name === table.name);
    if (!current || !strings(table.columns) || !strings(table.key) || JSON.stringify(table.key) !== JSON.stringify(current.key)
      || !table.columns.every((column) => current.columns.includes(column)) || !Number.isSafeInteger(table.rows)
      || !Array.isArray(table.parts) || !table.parts.every((item) => part(item) && item.key.startsWith(backup))) return null;
    tables.push({ name: current.name, sql: current.sql, columns: table.columns, key: table.key, rows: table.rows as number, parts: table.parts as Part[] });
  }
  return tables;
}

/**
 * Starts (or resumes) the restore of `backup`, a prefix like `backups/2026-11-28T061300Z/`, or of the newest complete
 * one (latest.json) when it is empty: only into an empty store, from a complete backup whose tables, primary keys and
 * columns this release has. The caller arms the Alarm when it starts.
 */
export async function startRestore(storage: BackupStorage, bucket: R2Bucket | undefined, named: string, now: number): Promise<StartedRestore> {
  if (named !== '' && !PREFIX.test(named)) return refused('invalid_backup');
  const resumed = resume(storage, named);
  if (resumed) return resumed;
  if (!storeIsEmpty(storage.sql)) return refused('store_not_empty');
  if (!bucket) return refused('backup_not_found');
  let backup = named;
  if (backup === '') {
    const latest = await bucket.get(LATEST);
    const key: unknown = latest === null ? null : await latest.json<{ key?: unknown }>().then((value) => value.key, () => null);
    if (typeof key !== 'string' || !PREFIX.test(key)) return refused('backup_not_found');
    backup = key;
  }
  const object = await bucket.get(backup + MANIFEST);
  if (!object) return refused('backup_not_found');
  let manifest: Manifest;
  try { manifest = await object.json(); } catch { return refused('backup_unsupported'); }
  if (manifest.format !== BACKUP_FORMAT || typeof manifest.created_at !== 'string' || !TIMESTAMP.test(manifest.created_at)) return refused('backup_unsupported');
  // A backup newer than this release: deploy the release that made it first.
  if (typeof manifest.schema_version !== 'number' || manifest.schema_version > SCHEMA_VERSION) return refused('backup_unsupported');
  const tables = manifestTables(manifest, storeTables(storage.sql), backup);
  if (tables === null) return refused('backup_unsupported');
  // Other requests ran while the backup was read: check again, with nothing awaited until the state is stored.
  const raced = resume(storage, backup);
  if (raced) return raced;
  if (!storeIsEmpty(storage.sql)) return refused('store_not_empty');
  const state: RestoreState = { backup, phase: 'running', started_at: now, finished_at: null, backup_created_at: Date.parse(manifest.created_at),
    schema_version: manifest.schema_version, tables, next: { table: 0, part: 0 }, loaded: {}, errors: 0, error_code: '', verification: null };
  // A refused operation run is no data: it goes, so that only the backup's rows are loaded and counted.
  storage.transactionSync(() => {
    deleteNoDataRows(storage.sql);
    storage.kv.put(RESTORE_KEY, state);
  });
  log({ started: backup, parts: restoreProgress(state).total });
  return { ok: true };
}

/** A part's text, checked against its SHA-256 and row count. */
async function readPart(bucket: R2Bucket, part: Part): Promise<string[]> {
  const object = await bucket.get(part.key);
  if (!object) throw new RestoreFailure('part_missing');
  const data = new Uint8Array(await object.arrayBuffer());
  if (await sha256Hex(data) !== part.sha256) throw new RestoreFailure('part_hash_mismatch');
  let text: string;
  try {
    text = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  } catch { throw new RestoreFailure('part_unreadable'); }
  const lines = text.split('\n').filter(Boolean);
  if (lines.length !== part.rows) throw new RestoreFailure('part_rows_mismatch');
  return lines;
}

function decodeValue(value: unknown): SqlStorageValue {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'object' && 'blob' in value && typeof value.blob === 'string')
    return Uint8Array.from(atob(value.blob), (character) => character.charCodeAt(0)).buffer;
  throw new RestoreFailure('part_unreadable');
}

/** Inserts a part's rows and reads them back by primary key: the same bytes, or the transaction rolls back. */
function load(storage: BackupStorage, table: Table, lines: string[]): void {
  let rows: unknown[][];
  try { rows = lines.map((line) => JSON.parse(line) as unknown[]); } catch { throw new RestoreFailure('part_unreadable'); }
  const columns = table.columns.map((column) => `"${column}"`).join(',');
  const insert = `INSERT INTO "${table.name}"(${columns}) VALUES (${table.columns.map(() => '?').join(',')})`;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== table.columns.length) throw new RestoreFailure('part_unreadable');
    const values = row.map(decodeValue);
    try { storage.sql.exec(insert, ...values); }
    catch { throw new RestoreFailure('insert_failed'); }
  }
  const first = rows[0], last = rows.at(-1);
  if (first === undefined || last === undefined) return;
  const stored = [...tableRows(storage.sql, table, { from: rowKey(table, first), through: rowKey(table, last) })].map(rowLine);
  if (stored.join('\n') !== lines.join('\n')) throw new RestoreFailure('row_mismatch');
}

/** Runs the restore's next step; answers when the next one is due, or null when it is done or failed. */
export async function restoreStep(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): Promise<number | null> {
  const state = restoreState(storage);
  if (state?.phase !== 'running') return null;
  try {
    if (!bucket) throw new RestoreFailure('backup_not_found');
    let budget = RESTORE_STEP_BYTES;
    let reads = 0;
    while (budget > 0 && reads < RESTORE_STEP_PARTS && state.next.table < state.tables.length) {
      const table = state.tables[state.next.table];
      const part = table?.parts[state.next.part];
      if (!table || !part) {
        state.next = { table: state.next.table + 1, part: 0 };
        continue;
      }
      reads += 1;
      const lines = await readPart(bucket, part);
      const next = { table: state.next.table, part: state.next.part + 1 };
      const loaded = { ...state.loaded, [table.name]: (state.loaded[table.name] ?? 0) + lines.length };
      storage.transactionSync(() => {
        load(storage, table, lines);
        storage.kv.put(RESTORE_KEY, { ...state, next, loaded, errors: 0, error_code: '' });
      });
      state.next = next;
      state.loaded = loaded;
      state.errors = 0;
      state.error_code = '';
      budget -= lines.reduce((sum, line) => sum + line.length + 1, 0);
    }
    if (state.next.table < state.tables.length) return now + RESTORE_CONTINUE_MS;
    finish(storage, state, now);
    return null;
  } catch (error) {
    const code = error instanceof RestoreFailure ? error.code : 'storage_error';
    const latest = restoreState(storage) ?? state;
    const errors = latest.errors + 1;
    const failed = errors >= RESTORE_MAX_ERRORS;
    log({ error: code, errors, ...(failed ? { failed: latest.backup } : {}) });
    storage.kv.put(RESTORE_KEY, { ...latest, errors, error_code: code, ...(failed ? { phase: 'failed', finished_at: now } : {}) });
    return failed ? null : now + RESTORE_RETRY_MS;
  }
}

/** The verification and the backup's fresh start, in one transaction. */
function finish(storage: BackupStorage, state: RestoreState, now: number): void {
  const verification: Verification[] = state.tables.map((table) => {
    const restored = storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${table.name}" WHERE ${rowFilter(table.name)}`).one().n;
    return { name: table.name, expected: table.rows, restored, ok: restored === table.rows };
  });
  const ok = verification.every((item) => item.ok);
  storage.transactionSync(() => {
    storage.kv.delete(BACKUP_KEY);
    storage.kv.put(RESTORE_KEY, { ...state, phase: ok ? 'done' : 'failed', finished_at: now, verification,
      error_code: ok ? '' : 'verification_failed' });
  });
  log({ [ok ? 'done' : 'failed']: state.backup, rows: verification.reduce((sum, item) => sum + item.restored, 0) });
}

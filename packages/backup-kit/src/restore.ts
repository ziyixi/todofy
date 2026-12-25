/**
 * The restore of a backup that sqlBackup wrote (write.ts) into an empty store of the same Durable Object class, from the
 * app's own bucket: the engine Home, Personal MCP and Storage share. Each app's restore.ts keeps its own entry (the
 * owner call that starts it, its answers and its view) and adds its fresh start; this module holds the rest. A restore
 * goes only into an empty store (rows that are no data, as the app's noDataRows says, are deleted at its start), and
 * until it is done the app refuses every other call and runs nothing else.
 *
 * The files the rows name go first (files.ts), for an app that has some. Then one bounded step per Alarm,
 * RESTORE_CONTINUE_MS apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES
 * of rows from at most RESTORE_STEP_PARTS parts (R2 reads count as subrequests). Each part is read from R2 and checked
 * against the manifest's SHA-256 and row count, then its rows go in (by rowid with their rowids; by key as they are),
 * are read back (by rowid or by primary key) and compared byte for byte, and the cursor moves, all in one transaction:
 * a failed step repeats the part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail the restore; the
 * owner resumes it with the same call.
 *
 * The last step counts every table's rows (and the KV keys loaded) against the manifest, adds the app's own checks and
 * writes that to the state; in one transaction it keeps each AUTOINCREMENT table's sequence at least at the backup's,
 * runs the app's fresh start (its sequence gaps and marks) and clears the backup job's state, so the store backs
 * itself up at once.
 *
 * A drill (`drill: true` at the start) is the same restore into a scratch object of the app's class: the same checks,
 * and the app's fresh start runs on real data too. Its end, passed or failed, empties the scratch in the same step and
 * keeps only the state, which stays unfinished for good: a scratch never serves, never backs itself up and never runs
 * the app's work, and the next drill starts over it. Logs carry keys, counts and codes only, never row content.
 */
import { limitedBucket } from '@ziyixi/worker-kit/dependency';
import { type FileSection, filesCheck, type FilesRestore, filesRestore, manifestFiles, restoreFiles } from './files.ts';
import { LATEST, timestamp, type BackupStorage } from './job.ts';
import { type CheckedPart, MANIFEST, sha256Hex } from './verify.ts';
import { APP_TABLES, rowLine, type SqlBackup, type StoreTable } from './write.ts';

/** A JSON object (not null, not an array) whose fields are still unchecked. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The restore's state in the object's KV (every app stored it under this key). */
export const RESTORE_KEY = 'restore';
/** Row JSON a step loads (at least one part), from at most RESTORE_STEP_PARTS parts. */
export const RESTORE_STEP_BYTES = 4_194_304; // 4 MiB (a literal, see write.ts's constants)
export const RESTORE_STEP_PARTS = 20;
export const RESTORE_CONTINUE_MS = 1000;
export const RESTORE_RETRY_MS = 30_000;
export const RESTORE_MAX_ERRORS = 3;
/** The KV keys' family (Personal MCP's): its rows are `[key, value]`. */
export const KV_FAMILY = 'kv';
const PREFIX = /^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/** A family of the manifest: a table, or the KV keys (`columns` null). */
export interface RestoreTable {
  name: string;
  columns: string[] | null;
  /** By key: the primary key the backup was read by. */
  key?: string[];
  rows: number;
  parts: CheckedPart[];
  /** An AUTOINCREMENT table's sequence at the backup. */
  sequence: number | null;
}
export interface Verification {
  name: string;
  expected: number;
  restored: number;
  ok: boolean;
}
export interface RestoreState {
  backup: string;
  phase: 'running' | 'done' | 'failed';
  /** A drill into a scratch object: emptied at its end, never finished for the app. */
  drill?: true;
  started_at: number;
  finished_at: number | null;
  backup_created_at: string;
  schema_version: number;
  tables: RestoreTable[];
  /** The files the rows name, put back first; absent for an app without any. */
  files?: FilesRestore;
  /** The next part to load. */
  next: { table: number; part: number };
  /** Rows loaded and read back, by family. */
  loaded: Record<string, number>;
  errors: number;
  error_code: string;
  /** After a failed step (`errors`): when it is tried again. */
  next_at?: number;
  verification: Verification[] | null;
}

/**
 * Why a start is refused: a name that is not `backups/<job start>/`, no such complete backup (or no bucket), a
 * manifest that is not this app's format, a backup newer than this release or with a table or columns it does not
 * have (`table` names it), a store with data, or another restore unfinished.
 */
export type RestoreRefusal =
  | 'invalid_backup'
  | 'backup_not_found'
  | 'backup_unreadable'
  | 'backup_unsupported'
  | 'store_not_empty'
  | 'restore_running';
export type StartedRestore =
  | { readonly ok: true; readonly state: RestoreState }
  | { readonly ok: false; readonly code: RestoreRefusal; readonly table?: string };

export interface SqlRestoreConfig {
  /** The step's error code when the bucket is not bound (Personal MCP says `backups_not_bound`). */
  unbound?: string;
  /** More checks once every table is in, after the row counts (Personal MCP's delivery totals). */
  verify?: (sql: SqlStorage, tables: ReadonlySet<string>) => Verification[];
  /** The app's fresh start, in the last step's transaction: its sequence gaps and marks. */
  finish?: (sql: SqlStorage, state: RestoreState, now: number) => void;
  /**
   * Tables of excludedTables that older backups of this app still hold and that a restore leaves out (Personal MCP's
   * push tables). Any other excluded table listed by a manifest is refused, as before.
   */
  retiredTables?: readonly string[];
  /** By table, the columns this release dropped: older backups still name them, and a restore leaves their values out. */
  retiredColumns?: Readonly<Record<string, readonly string[]>>;
}

export interface SqlRestore {
  restoreState: (storage: Pick<BackupStorage, 'kv'>) => RestoreState | undefined;
  /** A restore that is not done (failed included), or any drill: the app refuses other calls and runs nothing else. */
  restoreUnfinished: (storage: Pick<BackupStorage, 'kv'>) => boolean;
  /**
   * When the Alarm is due for the restore: now while one runs, RESTORE_RETRY_MS after a step that failed, never while a
   * failed one is unfinished, null without one.
   */
  restoreDue: (storage: Pick<BackupStorage, 'kv'>, now: number) => number | null;
  /** Parts loaded and in the backup. */
  restoreProgress: (state: RestoreState) => { readonly loaded: number; readonly total: number };
  /**
   * Starts (or resumes) the restore of `named`, a prefix like `backups/2026-10-28T052300Z/`, or of the newest complete
   * one (latest.json) when it is empty: only into an empty store, from a complete backup whose tables (and primary
   * keys) and columns this release has. An unfinished restore resumes for the same backup (or none named; a failed one
   * runs again) and refuses another. The caller arms the Alarm when it starts. With `replace`, the rows of a store that
   * is not empty go, in the transaction that starts the restore.
   */
  startRestore: (
    storage: BackupStorage,
    bucket: R2Bucket | undefined,
    named: string,
    now: number,
    options?: { drill?: boolean; replace?: boolean },
  ) => Promise<StartedRestore>;
  /** Runs the restore's next step; answers when the next one is due, or null when it is done or failed. */
  restoreStep: (storage: BackupStorage, bucket: R2Bucket | undefined, now: number) => Promise<number | null>;
}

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

const refused = (code: RestoreRefusal, table?: string): StartedRestore => ({
  ok: false,
  code,
  ...(table === undefined ? {} : { table }),
});
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const checkedPart = (value: unknown, prefix: string): value is CheckedPart =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as CheckedPart).key === 'string' &&
  (value as CheckedPart).key.startsWith(prefix) &&
  count((value as CheckedPart).rows) &&
  typeof (value as CheckedPart).sha256 === 'string';
const parts = (value: unknown, prefix: string): value is CheckedPart[] =>
  Array.isArray(value) && value.every((item) => checkedPart(item, prefix));

/** The state as it is stored; one written before this module (Personal MCP's `families`, Storage's time in ms) reads the same. */
type StoredState = Omit<RestoreState, 'tables' | 'next' | 'backup_created_at'> & {
  tables?: RestoreTable[];
  families?: RestoreTable[];
  next?: { table?: number; family?: number; part?: number };
  backup_created_at?: string | number;
};

function restoreState(storage: Pick<BackupStorage, 'kv'>): RestoreState | undefined {
  const stored = storage.kv.get<StoredState>(RESTORE_KEY);
  if (!stored) return undefined;
  const { families, tables, next, backup_created_at: created, ...rest } = stored;
  return {
    ...rest,
    tables: (tables ?? families ?? []).map((table) => ({ ...table, sequence: table.sequence ?? null })),
    next: { table: next?.table ?? next?.family ?? 0, part: next?.part ?? 0 },
    backup_created_at: typeof created === 'number' ? timestamp(created) : (created ?? ''),
  };
}

function restoreUnfinished(storage: Pick<BackupStorage, 'kv'>): boolean {
  const state = restoreState(storage);
  return state !== undefined && (state.phase !== 'done' || state.drill === true);
}

function restoreDue(storage: Pick<BackupStorage, 'kv'>, now: number): number | null {
  const state = restoreState(storage);
  if (state?.phase === 'running') return state.errors > 0 ? (state.next_at ?? now) : now;
  return restoreUnfinished(storage) ? Infinity : null;
}

function restoreProgress(state: RestoreState): { readonly loaded: number; readonly total: number } {
  const total = state.tables.reduce((sum, table) => sum + table.parts.length, 0);
  const loaded =
    state.tables.slice(0, state.next.table).reduce((sum, table) => sum + table.parts.length, 0) + state.next.part;
  return { loaded: Math.min(loaded, total), total };
}

/** A part's lines, checked against its SHA-256 and row count; an Error with a `code` otherwise. */
export async function partLines(bucket: R2Bucket, part: CheckedPart): Promise<string[]> {
  const object = await bucket.get(part.key);
  if (!object) throw new RestoreFailure('part_missing');
  const data = new Uint8Array(await object.arrayBuffer());
  if ((await sha256Hex(data)) !== part.sha256) throw new RestoreFailure('part_hash_mismatch');
  let text: string;
  try {
    text = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  } catch {
    throw new RestoreFailure('part_unreadable');
  }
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

/** The tables the app made in a store. */
const tableNames = (sql: SqlStorage): string[] =>
  sql
    .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE ${APP_TABLES}`)
    .toArray()
    .map((table) => table.name);

/** In a drill's scratch, before the app makes this release's tables: drops the ones an earlier drill left empty. */
export function dropTables(sql: SqlStorage): void {
  for (const name of tableNames(sql)) sql.exec(`DROP TABLE "${name}"`);
}

/** Empties a drill's scratch: every table's rows (again while triggers refill one) and every KV key. */
function wipe(storage: BackupStorage): void {
  storage.transactionSync(() => {
    const numbered =
      storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'`).toArray().length > 0;
    const tables = [...tableNames(storage.sql), ...(numbered ? ['sqlite_sequence'] : [])];
    for (let pass = 0; pass < 3; pass += 1) {
      const left = tables.filter((name) => storage.sql.exec(`SELECT 1 FROM "${name}" LIMIT 1`).toArray().length);
      if (!left.length) break;
      for (const name of left) storage.sql.exec(`DELETE FROM "${name}"`);
    }
    for (const [key] of [...storage.kv.list()]) storage.kv.delete(key);
  });
}

/** What every restore step reads: the app's backup (its format, tables and order) and its restore hooks. */
interface RestoreContext {
  readonly backup: SqlBackup;
  readonly config: SqlRestoreConfig;
}

type Manifest = Record<string, unknown> & { readonly created_at: string };

/** An unfinished restore: resumed for the same backup (or none named), refused for another; a drill's end starts over. */
function resume(storage: BackupStorage, named: string, drill: boolean): StartedRestore | null {
  const current = restoreState(storage);
  if (!current) return null;
  if (current.drill) {
    if (!drill) return refused('restore_running');
    if (current.phase !== 'running') return null;
  } else {
    if (current.phase === 'done') return null;
    if (drill) return refused('restore_running');
  }
  if (named !== '' && current.backup !== named) return refused('restore_running');
  if (current.phase === 'failed')
    storage.kv.put(RESTORE_KEY, { ...current, phase: 'running', errors: 0, error_code: '' });
  return { ok: true, state: restoreState(storage) ?? current };
}

/** A backup's columns of a table that this release has not dropped. */
const keptColumns = ({ retiredColumns }: SqlRestoreConfig, table: string, columns: readonly string[]): string[] => {
  const retired = retiredColumns?.[table] ?? [];
  return columns.filter((column) => !retired.includes(column));
};

/**
 * The manifest's families when this release has each table with its columns (and primary key). A retired table
 * (config.retiredTables) that an older backup still holds is not restored, nor is a retired column (retiredColumns).
 */
function manifestTables(
  { backup, config }: RestoreContext,
  manifest: Record<string, unknown>,
  store: readonly StoreTable[],
  prefix: string,
): RestoreTable[] | StartedRestore {
  const { order } = backup.config;
  if (!Array.isArray(manifest.tables)) return refused('backup_unreadable');
  const all: unknown[] = manifest.tables;
  if (!all.every((table) => isRecord(table) && typeof table.name === 'string' && strings(table.columns)))
    return refused('backup_unreadable');
  const retired = config.retiredTables ?? [];
  const listed = (all as { name: string }[]).filter((table) => !retired.includes(table.name));
  // A table or columns this release does not have first, whatever else is wrong with the backup.
  for (const table of listed as { name: string; columns: string[]; key?: unknown }[]) {
    const current = store.find((candidate) => candidate.name === table.name);
    if (
      !current ||
      !keptColumns(config, table.name, table.columns).every((column) => current.columns.includes(column)) ||
      (order === 'key' ? JSON.stringify(table.key) !== JSON.stringify(current.key) : table.columns[0] !== 'rowid')
    )
      return refused('backup_unsupported', table.name);
  }
  const tables: RestoreTable[] = [];
  for (const table of listed as {
    name: string;
    columns: string[];
    rows?: unknown;
    parts?: unknown;
    sequence?: unknown;
  }[]) {
    if (!count(table.rows) || !parts(table.parts, prefix)) return refused('backup_unreadable');
    const key = store.find((candidate) => candidate.name === table.name)?.key;
    tables.push({
      name: table.name,
      columns: table.columns,
      ...(order === 'key' ? { key: key ?? [] } : {}),
      rows: table.rows,
      parts: table.parts,
      sequence: typeof table.sequence === 'number' ? table.sequence : null,
    });
  }
  if (backup.config.kvSkip !== undefined) {
    const kv = manifest.kv;
    if (!isRecord(kv) || !count(kv.rows) || !parts(kv.parts, prefix)) return refused('backup_unreadable');
    tables.push({ name: KV_FAMILY, columns: null, rows: kv.rows, parts: kv.parts, sequence: null });
  }
  return tables;
}

/**
 * The backup to restore: the named one, or the newest complete one's (latest.json). A latest.json that names no backup
 * is refused as unreadable, not as none: a store that heard "none" would start again empty.
 */
export async function backupPrefix(bucket: R2Bucket, named: string): Promise<string | StartedRestore> {
  if (named !== '') return named;
  const latest = await bucket.get(LATEST);
  if (latest === null) return refused('backup_not_found');
  let value: unknown;
  try {
    value = await latest.json();
  } catch {
    value = null;
  }
  const key = isRecord(value) ? value.key : null;
  return typeof key === 'string' && PREFIX.test(key) ? key : refused('backup_unreadable');
}

/** The backup's manifest when it is in the app's format with a creation time, or the refusal. */
async function readManifest(
  bucket: R2Bucket,
  prefix: string,
  format: string,
): Promise<{ readonly manifest: Manifest } | { readonly refusal: StartedRestore }> {
  const object = await bucket.get(prefix + MANIFEST);
  if (!object) return { refusal: refused('backup_not_found') };
  let manifest: unknown;
  try {
    manifest = await object.json();
  } catch {
    return { refusal: refused('backup_unreadable') };
  }
  if (
    !isRecord(manifest) ||
    manifest.format !== format ||
    typeof manifest.created_at !== 'string' ||
    !TIMESTAMP.test(manifest.created_at)
  )
    return { refusal: refused('backup_unreadable') };
  return { manifest: manifest as Manifest };
}

/** The new restore's first state, with nothing loaded yet. */
function firstState(
  prefix: string,
  manifest: Manifest,
  schema: number,
  { tables, drill, now, files }: Pick<RestoreState, 'tables'> & { drill: boolean; now: number; files: boolean },
): RestoreState {
  return {
    backup: prefix,
    phase: 'running',
    ...(drill ? { drill: true as const } : {}),
    started_at: now,
    finished_at: null,
    backup_created_at: manifest.created_at,
    schema_version: schema,
    tables,
    ...(files ? { files: filesRestore() } : {}),
    next: { table: 0, part: 0 },
    loaded: {},
    errors: 0,
    error_code: '',
    verification: null,
  };
}

/** Reads a part's rows (JSON lines); a line that is not JSON fails the part. */
function parseRows(lines: string[]): unknown[] {
  try {
    return lines.map((line) => JSON.parse(line) as unknown);
  } catch {
    throw new RestoreFailure('part_unreadable');
  }
}

/** Puts a part's key-value pairs and reads each back. */
function loadKv(storage: BackupStorage, rows: unknown[]): void {
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string')
      throw new RestoreFailure('part_unreadable');
    storage.kv.put(row[0], row[1]);
    if (JSON.stringify([row[0], storage.kv.get(row[0])]) !== JSON.stringify(row))
      throw new RestoreFailure('row_mismatch');
  }
}

/** Inserts a part's rows and reads them back: the same bytes, or the transaction rolls back. */
function load({ backup, config }: RestoreContext, storage: BackupStorage, table: RestoreTable, lines: string[]): void {
  const rows = parseRows(lines);
  const saved = table.columns;
  if (saved === null) {
    loadKv(storage, rows);
    return;
  }
  const kept = keptColumns(config, table.name, saved);
  const columns = kept.map((column) => `"${column}"`).join(',');
  const insert = `INSERT INTO "${table.name}"(${columns}) VALUES (${kept.map(() => '?').join(',')})`;
  const checked: unknown[][] = [];
  for (const line of rows) {
    if (!Array.isArray(line) || line.length !== saved.length) throw new RestoreFailure('part_unreadable');
    const row: unknown[] = line.filter((_, index) => kept.includes(saved[index] ?? ''));
    const values = row.map(decodeValue);
    try {
      storage.sql.exec(insert, ...values);
    } catch {
      throw new RestoreFailure('insert_failed');
    }
    checked.push(row);
  }
  const first = checked[0],
    last = checked.at(-1);
  if (first === undefined || last === undefined) return;
  let stored: Iterable<unknown[]>;
  if (table.key) {
    const keyed = { name: table.name, sql: '', columns: kept, key: table.key };
    stored = backup.tableRows(storage.sql, keyed, {
      from: backup.rowKey(keyed, first),
      through: backup.rowKey(keyed, last),
    });
  } else {
    stored = storage.sql
      .exec(
        `SELECT ${columns} FROM "${table.name}" WHERE rowid >= ? AND rowid <= ? ORDER BY rowid`,
        first[0] as number,
        last[0] as number,
      )
      .raw();
  }
  const expected = kept.length === saved.length ? lines : checked.map((row) => JSON.stringify(row));
  if ([...stored].map(rowLine).join('\n') !== expected.join('\n')) throw new RestoreFailure('row_mismatch');
}

/** The verification, the sequences that must not go back and the app's fresh start, in one transaction; a drill's end. */
function finish({ backup, config }: RestoreContext, storage: BackupStorage, state: RestoreState, now: number): void {
  const verification: Verification[] = state.tables.map((table) => {
    const restored =
      table.columns === null
        ? (state.loaded[table.name] ?? 0)
        : storage.sql
            .exec<{ n: number }>(`SELECT count(*) AS n FROM "${table.name}" WHERE ${backup.rowFilter(table.name)}`)
            .one().n;
    return { name: table.name, expected: table.rows, restored, ok: restored === table.rows };
  });
  verification.push(...(config.verify?.(storage.sql, new Set(state.tables.map((table) => table.name))) ?? []));
  if (state.drill && state.files) verification.push(filesCheck(state.files));
  const ok = verification.every((item) => item.ok);
  const end: RestoreState = {
    ...state,
    phase: ok ? 'done' : 'failed',
    finished_at: now,
    verification,
    error_code: ok ? '' : 'verification_failed',
  };
  storage.transactionSync(() => {
    // Never below the backup's sequence: rows after its last one may have been numbered already.
    for (const table of state.tables) {
      if (table.sequence === null || table.columns === null) continue;
      storage.sql.exec('DELETE FROM sqlite_sequence WHERE name = ?', table.name);
      storage.sql.exec(
        `INSERT INTO sqlite_sequence (name, seq) VALUES (?, max((SELECT coalesce(max(rowid), 0) FROM "${table.name}"), ?))`,
        table.name,
        table.sequence,
      );
    }
    config.finish?.(storage.sql, state, now);
    backup.startOver(storage, now);
    storage.kv.put(RESTORE_KEY, end);
  });
  if (state.drill) {
    wipe(storage);
    storage.kv.put(RESTORE_KEY, end);
  }
  log({
    [ok ? 'done' : 'failed']: state.backup,
    rows: verification.reduce((sum, item) => sum + item.restored, 0),
    ...(state.drill ? { drill: true } : {}),
  });
}

/** Loads parts in order within one step's byte and read budget, each in its own transaction with its progress. */
async function loadParts(
  context: RestoreContext,
  storage: BackupStorage,
  bucket: R2Bucket,
  state: RestoreState,
): Promise<void> {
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
    const lines = await partLines(bucket, part);
    const next = { table: state.next.table, part: state.next.part + 1 };
    const loaded = { ...state.loaded, [table.name]: (state.loaded[table.name] ?? 0) + lines.length };
    storage.transactionSync(() => {
      load(context, storage, table, lines);
      storage.kv.put(RESTORE_KEY, { ...state, next, loaded, errors: 0, error_code: '' });
    });
    state.next = next;
    state.loaded = loaded;
    state.errors = 0;
    state.error_code = '';
    budget -= lines.reduce((sum, line) => sum + line.length + 1, 0);
  }
}

/** The next files of the backup, back into the app's bucket. The manifest is read again: its list can be long. */
async function filesStep(
  { backup }: RestoreContext,
  storage: BackupStorage,
  bucket: R2Bucket,
  state: RestoreState,
): Promise<void> {
  const { files } = backup.config;
  if (!files || !state.files) return;
  const read = await readManifest(bucket, state.backup, backup.config.format);
  const section: FileSection | null = 'refusal' in read ? null : manifestFiles(read.manifest);
  if (section === null) throw new RestoreFailure('backup_unreadable');
  try {
    await restoreFiles(files, state.files, { sql: storage.sql, bucket, drill: state.drill === true, section });
    state.errors = 0;
    state.error_code = '';
  } finally {
    // The files looked at before a failure are not looked at again.
    storage.kv.put(RESTORE_KEY, state);
  }
}

/** Counts a failed step; the third in a row fails the restore (and wipes a drill's rows). */
function stepFailed(storage: BackupStorage, state: RestoreState, error: unknown, now: number): number | null {
  const code = error instanceof RestoreFailure ? error.code : 'storage_error';
  const latest = restoreState(storage) ?? state;
  const errors = latest.errors + 1;
  const failed = errors >= RESTORE_MAX_ERRORS;
  const next = failed ? null : now + RESTORE_RETRY_MS;
  log({
    error: code,
    errors,
    ...(failed ? { failed: latest.backup } : {}),
    ...(latest.drill ? { drill: true } : {}),
  });
  const end: RestoreState = {
    ...latest,
    errors,
    error_code: code,
    ...(next === null ? { phase: 'failed' as const, finished_at: now } : { next_at: next }),
  };
  if (failed && latest.drill) wipe(storage);
  storage.kv.put(RESTORE_KEY, end);
  return next;
}

async function restoreStep(
  context: RestoreContext,
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
): Promise<number | null> {
  const state = restoreState(storage);
  if (state?.phase !== 'running') return null;
  try {
    if (!bucket) throw new RestoreFailure(context.config.unbound ?? 'backup_not_found');
    if (state.files && state.files.next !== null) {
      await filesStep(context, storage, bucket, state);
      return now + RESTORE_CONTINUE_MS;
    }
    await loadParts(context, storage, bucket, state);
    if (state.next.table < state.tables.length) return now + RESTORE_CONTINUE_MS;
    finish(context, storage, state, now);
    return null;
  } catch (error) {
    return stepFailed(storage, state, error, now);
  }
}

export function sqlRestore(backup: SqlBackup, config: SqlRestoreConfig = {}): SqlRestore {
  const context: RestoreContext = { backup, config };
  const { format, schemaVersion } = backup.config;

  async function startRestore(
    storage: BackupStorage,
    bound: R2Bucket | undefined,
    named: string,
    now: number,
    { drill = false, replace = false }: { drill?: boolean; replace?: boolean } = {},
  ): Promise<StartedRestore> {
    const filled = () => !replace && !backup.storeIsEmpty(storage.sql);
    if (named !== '' && !PREFIX.test(named)) return refused('invalid_backup');
    const resumed = resume(storage, named, drill);
    if (resumed) return resumed;
    if (filled()) return refused('store_not_empty');
    if (!bound) return refused('backup_not_found');
    const bucket = limitedBucket(bound);
    const prefix = await backupPrefix(bucket, named);
    if (typeof prefix !== 'string') return prefix;
    const read = await readManifest(bucket, prefix, format);
    if ('refusal' in read) return named === '' ? refused('backup_unreadable') : read.refusal;
    const { manifest } = read;
    // A backup newer than this release: deploy the release that made it first.
    const schema = manifest.schema_version;
    if (typeof schema !== 'number' || schema > schemaVersion) return refused('backup_unsupported');
    const tables = manifestTables(context, manifest, backup.storeTables(storage.sql), prefix);
    if (!Array.isArray(tables)) return tables;
    // Other calls ran while the backup was read: check again, with nothing awaited until the state is stored.
    const raced = resume(storage, prefix, drill);
    if (raced) return raced;
    if (filled()) return refused('store_not_empty');
    const files = backup.config.files !== undefined;
    if (files && manifestFiles(manifest) === null) return refused('backup_unreadable');
    const state = firstState(prefix, manifest, schema, { tables, drill, now, files });
    // Rows that are no data would collide with the backup's own or be counted with them.
    storage.transactionSync(() => {
      if (replace) backup.deleteRows(storage.sql);
      else backup.deleteNoDataRows(storage.sql);
      storage.kv.put(RESTORE_KEY, state);
    });
    log({ started: prefix, parts: restoreProgress(state).total, ...(drill ? { drill: true } : {}) });
    return { ok: true, state };
  }

  return {
    restoreState,
    restoreUnfinished,
    restoreDue,
    restoreProgress,
    startRestore,
    restoreStep: (storage, bucket, now) => restoreStep(context, storage, bucket && limitedBucket(bucket), now),
  };
}

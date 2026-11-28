/**
 * The daily backup of StorageState (docs/backup.md): every table of its SQLite but the provider's secrets, into the
 * private bucket `storage-backups` (binding STORAGE_BACKUPS), one bounded step per Alarm of the object (state.ts). The
 * format and rules are Personal MCP's (personal-mcp/worker/src/backup.ts), copied because apps never import each other,
 * without its KV family (StorageState keeps its data in SQL; its KV holds only this job's, a restore's and the alarm
 * scheduler's own state) and keyed by each table's primary key instead of its rowid: `usage_daily` is a WITHOUT ROWID
 * table, and the metadata rows a backup leaves out must never collide with a restored row.
 *
 *   backups/<job start>/tables/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a
 *                                                         JSON array of its columns, in primary-key order
 *   backups/<job start>/manifest.json                     written after every part: a prefix without it is incomplete
 *   latest.json                                           {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-11-28T061300Z`). The manifest (storage-backup-v1) holds the
 * schema version, each table's CREATE statement, columns and primary key, and each part's rows, bytes and SHA-256.
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`) and EXCLUDED_TABLES, and every row but the metadata
 * keys in SECRET_METADATA_KEYS: the Dropbox connection (its refresh token), a pending authorization and the cursor-signing
 * key. After a restore the owner connects Dropbox again, and a new object signs new continuations (old ones last 24 hours
 * anyway). A table added later is backed up without a change here; it needs a primary key.
 *
 * A job starts daily at 06:13 UTC, and at once when the object has no backup state yet (the first job after the release
 * that bound the bucket, or after a restore). A store without rows (a new object waiting for its restore; NO_DATA_ROWS
 * do not count) writes no backup, so latest.json keeps naming real data. Each step reads synchronously, the tables with the fewest rows first,
 * until STEP_BYTES: a store that fits is one consistent snapshot (StorageState's tables fit one step), and a larger one
 * reads the next rows of its biggest tables, by primary key, in later steps. A cursor moves only after its part is
 * stored, so a failed step repeats from there and overwrites the same keys. MAX_ERRORS failed steps in a row fail the
 * job, which starts again FAILED_RETRY_MS later, or at the next 06:13 after MAX_FAILED_JOBS failed jobs in a row. A job
 * never touches another backup; after its manifest, all but the newest KEEP complete backups are deleted with every
 * incomplete prefix older than it.
 *
 * Only the Alarm calls R2. Logs carry keys, counts and codes only, never row content.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';

export const BACKUP_FORMAT = 'storage-backup-v1';
/**
 * StorageState's schema. Bump it with any table or column change (test/runtime/backup.test.ts pins the tables). 2: the
 * manifest cleanup's `cleanup_batches` and `cleanup_entries` and the namespaces' `cleanup` switch; a version 1 backup
 * restores into it.
 */
export const SCHEMA_VERSION = 2;
export const BACKUP_ROOT = 'backups/';
export const MANIFEST = 'manifest.json';
export const LATEST = 'latest.json';
/** Complete backups kept, the new one included. */
export const KEEP = 30;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const STEP_BYTES = 4 << 20;
const HOUR_MS = 3_600_000;
/** While a job runs, the next step comes this soon; after a failed step, ERROR_RETRY_MS. */
export const CONTINUE_MS = 1000;
export const ERROR_RETRY_MS = 60_000;
export const MAX_ERRORS = 3;
export const FAILED_RETRY_MS = HOUR_MS;
export const MAX_FAILED_JOBS = 3;
/** backup_stale: no complete backup for this long, or since the first step while there is none. */
export const BACKUP_STALE_MS = 72 * HOUR_MS;
/** 06:13 UTC: clear of the other apps' daily backups (04:17 to 05:47). */
const RUN_MINUTE = 6 * 60 + 13;
const MAX_LIST_PAGES = 10;
/** The KV keys of the job's and a restore's own state. */
export const BACKUP_KEY = 'backup';
export const RESTORE_KEY = 'restore';
/** Tables a backup leaves out and a restore does not fill; none today. */
export const EXCLUDED_TABLES: readonly string[] = [];
/** Metadata rows a backup leaves out: the provider's refresh token, a pending authorization, the cursor-signing key. */
export const SECRET_METADATA_KEYS: readonly string[] = ['connection', 'pending', 'cursor_key'];
/** The rows of a table a backup holds: SQL a row must match, by table. */
const ROW_FILTERS: Readonly<Record<string, string>> = {
  metadata: `key NOT IN (${SECRET_METADATA_KEYS.map((key) => `'${key}'`).join(',')})`,
};
/**
 * Rows a backup holds that are no data, by table, as SQL a row matches (never NULL): an operation run that was refused
 * (op-runs.ts), which Ops answers on a new object too. They do not make a store non-empty, and a restore deletes them
 * before it loads; a backup still holds them, so a manifest's row counts stay what they were.
 */
const NO_DATA_ROWS: Readonly<Record<string, string>> = { op_runs: "outcome IS 'refused'" };

export type BackupStorage = Pick<DurableObjectStorage, 'sql' | 'kv' | 'transactionSync'>;
export interface BackupPart {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}
export interface StoreTable {
  name: string;
  /** CREATE TABLE as SQLite keeps it. */
  sql: string;
  /** The columns in their order. */
  columns: string[];
  /** The primary key's columns in key order: the parts' row order and every cursor. */
  key: string[];
}
interface Cursor extends StoreTable {
  /** The primary key of the last row stored; null before the first. */
  last: unknown[] | null;
  done: boolean;
  parts: BackupPart[];
}
interface Job {
  prefix: string;
  started_at: number;
  next_at: number;
  errors: number;
  /** Null until the first step plans the tables. */
  tables: Cursor[] | null;
}
export interface BackupState {
  /** When the object ran its first job (ms): a first backup's stale time runs from it. */
  since: number | null;
  /** When the next job may start (ms); 0 at once. */
  next_run: number;
  /** Failed jobs since the last complete one. */
  failed_jobs: number;
  status: 'never' | 'ok' | 'failed';
  last_backup_at: number | null;
  last_key: string;
  error_code: string;
  job: Job | null;
}
/** What the Ops status and GetBackupStatus report: none of it without the binding. */
export interface BackupFacts {
  status: 'never' | 'ok' | 'failed' | 'running';
  last_backup_at: number | null;
  last_key: string;
  since: number | null;
}

/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ backup: fields }));
}

/** `2026-11-28T06:13:00Z`: the manifest's times. */
export function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The first 06:13 UTC after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
export function nextRun(now: number, skipToday = false): number {
  const day = Math.floor(now / (24 * HOUR_MS)) * 24 * HOUR_MS;
  let at = day + RUN_MINUTE * 60_000;
  if (at <= now || skipToday) at += 24 * HOUR_MS;
  return at;
}

const quoted = (columns: readonly string[]): string => columns.map((column) => `"${column}"`).join(',');

/** The SQL a table's rows must match to be in a backup; TRUE for every row. */
export function rowFilter(table: string): string {
  return ROW_FILTERS[table] ?? 'TRUE';
}

/** Every table of the store but SQLite's, Cloudflare's and EXCLUDED_TABLES, by name, with its primary key. */
export function storeTables(sql: SqlStorage): StoreTable[] {
  return sql.exec<{ name: string; sql: string }>(`SELECT name, sql FROM sqlite_master
      WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name`).toArray()
    .filter((table) => !EXCLUDED_TABLES.includes(table.name))
    .map((table) => {
      if (!/^[a-z_][a-z0-9_]*$/.test(table.name)) throw new Error('backup_table_name');
      const info = sql.exec<{ name: string; pk: number }>(`PRAGMA table_info("${table.name}")`).toArray();
      const key = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
      if (key.length === 0) throw new Error('backup_table_key');
      return { name: table.name, sql: table.sql, columns: info.map((column) => column.name), key };
    });
}

/** No row in any table a backup holds but NO_DATA_ROWS: a new object (its own cursor-signing key aside), which a restore
 * may fill. */
export function storeIsEmpty(sql: SqlStorage): boolean {
  return storeTables(sql).every((table) => !sql.exec(`SELECT 1 FROM "${table.name}"
    WHERE ${rowFilter(table.name)} AND NOT (${NO_DATA_ROWS[table.name] ?? 'FALSE'}) LIMIT 1`).toArray().length);
}

/** Deletes the NO_DATA_ROWS of an empty store, before a restore fills it. */
export function deleteNoDataRows(sql: SqlStorage): void {
  for (const table of storeTables(sql)) {
    const rows = NO_DATA_ROWS[table.name];
    if (rows !== undefined) sql.exec(`DELETE FROM "${table.name}" WHERE ${rows}`);
  }
}

/** A value as the parts hold it: text, numbers and NULL as they are, a blob as {"blob": "<base64>"}. */
export function encodeValue(value: unknown): unknown {
  if (!(value instanceof ArrayBuffer)) return value;
  let binary = '';
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return { blob: btoa(binary) };
}

export function rowLine(row: readonly unknown[]): string {
  return JSON.stringify(row.map(encodeValue));
}

/** Key bounds of a read: rows after `after`, from `from` on, through `through`, each a primary key. */
export interface KeyRange {
  readonly after?: readonly unknown[] | null;
  readonly from?: readonly unknown[];
  readonly through?: readonly unknown[];
}

/** The rows of `table` a backup holds, in primary-key order, within `range`. */
export function tableRows(sql: SqlStorage, table: StoreTable, range: KeyRange = {}): Iterable<unknown[]> {
  const key = `(${quoted(table.key)})`, slots = `(${table.key.map(() => '?').join(',')})`;
  const bounds: string[] = [], values: unknown[] = [];
  for (const [operator, bound] of [['>', range.after], ['>=', range.from], ['<=', range.through]] as const) {
    if (bound === undefined || bound === null) continue;
    bounds.push(` AND ${key} ${operator} ${slots}`);
    values.push(...bound);
  }
  return sql.exec(`SELECT ${quoted(table.columns)} FROM "${table.name}" WHERE ${rowFilter(table.name)}${bounds.join('')}
    ORDER BY ${quoted(table.key)}`, ...values as SqlStorageValue[]).raw();
}

/** The primary key of a row as tableRows reads it. */
export function rowKey(table: StoreTable, row: readonly unknown[]): unknown[] {
  return table.key.map((column) => row[table.columns.indexOf(column)]);
}

export async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function newState(): BackupState {
  return { since: null, next_run: 0, failed_jobs: 0, status: 'never', last_backup_at: null, last_key: '', error_code: '', job: null };
}

function newJob(now: number): Job {
  return { prefix: `${BACKUP_ROOT}${timestamp(now).replaceAll(':', '')}/`, started_at: now, next_at: now, errors: 0, tables: null };
}

/** The facts Ops and GetBackupStatus report, and when the next step is due: Infinity without the binding. */
export function backupStatus(storage: BackupStorage, bucket: R2Bucket | undefined): { facts: BackupFacts | null; due: number } {
  if (!bucket) return { facts: null, due: Infinity };
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  if (!state) return { facts: { status: 'never', last_backup_at: null, last_key: '', since: null }, due: 0 };
  return {
    facts: { status: state.job ? 'running' : state.status, last_backup_at: state.last_backup_at, last_key: state.last_key, since: state.since },
    due: state.job ? state.job.next_at : state.next_run,
  };
}

/**
 * Ops' view (ops-status.ts): the counter backup_age_seconds and the last backup's time once there is one, the signals
 * backup_stale (critical) and backup_failed (warning, the last job failed). Nothing without the binding.
 */
export function backupOps(facts: BackupFacts | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  const last = facts?.last_backup_at ?? null;
  const age = last === null ? null : Math.max(Math.floor((now - last) / 1000), 0);
  if (age !== null) counters.backup_age_seconds = age;
  const since = last ?? facts?.since ?? null;
  if (since !== null && now - since > BACKUP_STALE_MS) signals.push({ code: 'backup_stale', severity: Severity.CRITICAL,
    metrics: age === null ? { has_backup: 0 } : { age_seconds: age, has_backup: 1 } });
  if (facts?.status === 'failed') signals.push({ code: 'backup_failed', severity: Severity.WARNING, metrics: {} });
  return { counters, signals, lastBackupAt: last === null ? null : new Date(last).toISOString() };
}

/** Runs the step due at `now`, if any. The caller arms the Alarm for backupStatus().due. */
export async function runBackup(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): Promise<void> {
  if (!bucket) return;
  const state = storage.kv.get<BackupState>(BACKUP_KEY) ?? newState();
  if (!state.job) {
    if (state.next_run > now) return;
    if (storeIsEmpty(storage.sql)) {
      state.next_run = nextRun(now);
      storage.kv.put(BACKUP_KEY, state);
      return;
    }
    state.since ??= now;
    state.job = newJob(now);
  }
  const job = state.job;
  if (job.next_at > now) return;
  const step = job.tables?.every((table) => table.done) === true ? 'finish' : 'export';
  try {
    if (step === 'export') await exportStep(storage, bucket, job);
    else await finish(bucket, state, job, now);
    job.errors = 0;
    job.next_at = now + CONTINUE_MS;
  } catch (error) {
    // R2 failed (or a bug): the step runs again from the parts stored so far.
    job.errors += 1;
    job.next_at = now + ERROR_RETRY_MS;
    log({ error: error instanceof Error ? error.name : 'unknown', step, errors: job.errors });
    if (job.errors >= MAX_ERRORS) {
      log({ failed: 'storage_error', prefix: job.prefix });
      state.job = null;
      state.failed_jobs += 1;
      state.status = 'failed';
      state.error_code = 'storage_error';
      state.next_run = state.failed_jobs < MAX_FAILED_JOBS ? now + FAILED_RETRY_MS : nextRun(now);
    }
  }
  storage.kv.put(BACKUP_KEY, state);
}

/** Every table with the rows it holds, fewest first, so the small ones share the first step's read. */
function plan(sql: SqlStorage): Cursor[] {
  return storeTables(sql)
    .map((table) => {
      const { n } = sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${table.name}" WHERE ${rowFilter(table.name)}`).one();
      return { table: { ...table, last: null, done: n === 0, parts: [] }, rows: n };
    })
    .sort((a, b) => a.rows - b.rows || (a.table.name < b.table.name ? -1 : 1))
    .map(({ table }) => table);
}

/**
 * One step: plans on the first, then reads synchronously (nothing else runs in between) each open table's next rows up
 * to STEP_BYTES, and stores one part per table it read. A cursor moves only after its part.
 */
async function exportStep(storage: BackupStorage, bucket: R2Bucket, job: Job): Promise<void> {
  job.tables ??= plan(storage.sql);
  let budget = STEP_BYTES;
  const reads: { lines: string[]; store: (part: BackupPart | null) => void; key: string }[] = [];
  for (const cursor of job.tables) {
    if (cursor.done || budget <= 0) continue;
    const lines: string[] = [];
    let last = cursor.last;
    let done = true;
    for (const row of tableRows(storage.sql, cursor, { after: cursor.last })) {
      if (budget <= 0) { done = false; break; }
      const line = rowLine(row);
      lines.push(line);
      budget -= line.length + 1;
      last = rowKey(cursor, row);
    }
    reads.push({ lines, key: `${job.prefix}tables/${cursor.name}/${String(cursor.parts.length + 1).padStart(5, '0')}.ndjson.gz`,
      store: (part) => { if (part) cursor.parts.push(part); cursor.last = last; cursor.done = done; } });
  }
  for (const read of reads) read.store(read.lines.length ? await storePart(bucket, read.key, read.lines) : null);
}

async function storePart(bucket: R2Bucket, key: string, lines: string[]): Promise<BackupPart> {
  const gzip = new Blob([`${lines.join('\n')}\n`]).stream().pipeThrough(new CompressionStream('gzip'));
  const data = new Uint8Array(await new Response(gzip).arrayBuffer());
  const sha256 = await sha256Hex(data);
  await bucket.put(key, data, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { sha256 } });
  return { key, rows: lines.length, bytes: data.byteLength, sha256 };
}

const total = (parts: BackupPart[], field: 'rows' | 'bytes') => parts.reduce((sum, part) => sum + part[field], 0);

/** Writes the manifest (it marks the backup complete) and latest.json, then applies retention. */
async function finish(bucket: R2Bucket, state: BackupState, job: Job, now: number): Promise<void> {
  const tables = [...job.tables ?? []].sort((a, b) => (a.name < b.name ? -1 : 1)).map((table) => ({
    name: table.name, sql: table.sql, columns: table.columns, key: table.key,
    rows: total(table.parts, 'rows'), bytes: total(table.parts, 'bytes'), parts: table.parts,
  }));
  const manifest = {
    format: BACKUP_FORMAT,
    started_at: timestamp(job.started_at),
    created_at: timestamp(now),
    schema_version: SCHEMA_VERSION,
    // Each part holds the next rows by `key`, as the table held them when its step read it.
    tables,
    excluded: { tables: EXCLUDED_TABLES, metadata_keys: SECRET_METADATA_KEYS },
  };
  const json = { httpMetadata: { contentType: 'application/json' } };
  await bucket.put(job.prefix + MANIFEST, JSON.stringify(manifest, null, 1), json);
  await bucket.put(LATEST, JSON.stringify({ key: job.prefix }), json);
  state.job = null;
  state.failed_jobs = 0;
  state.status = 'ok';
  state.error_code = '';
  state.last_backup_at = now;
  state.last_key = job.prefix;
  state.next_run = nextRun(now, true);
  log({ done: job.prefix, rows: tables.reduce((sum, table) => sum + table.rows, 0) });
  try {
    await applyRetention(bucket, job.prefix);
  } catch (error) {
    // The backup is complete; the next one retries the cleanup.
    log({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
}

/**
 * Every complete backup but the newest KEEP (`current` counts) and every incomplete one older than `current`. One listing
 * of the backups finds both, so the cleanup costs a few R2 calls (subrequests) however many backups there are.
 */
async function applyRetention(bucket: R2Bucket, current: string): Promise<void> {
  const keys = new Map<string, string[]>();
  const complete = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under the backups');
    const listed = await bucket.list({ prefix: BACKUP_ROOT, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const { key } of listed.objects) {
      const prefix = key.slice(0, key.indexOf('/', BACKUP_ROOT.length) + 1);
      if (!prefix || prefix >= current) continue;
      keys.set(prefix, [...keys.get(prefix) ?? [], key]);
      if (key === prefix + MANIFEST) complete.add(prefix);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  const kept = new Set([...complete].sort().reverse().slice(0, KEEP - 1));
  const doomed = [...keys].filter(([prefix]) => !kept.has(prefix));
  const deleted = doomed.flatMap(([, objects]) => objects);
  for (let index = 0; index < deleted.length; index += 1000) await bucket.delete(deleted.slice(index, index + 1000));
  for (const [prefix] of doomed) log({ deleted: prefix });
}

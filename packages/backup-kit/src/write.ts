/**
 * Writing the daily backup of a Durable Object's SQLite (and, where the app keeps data there, its KV) into the app's
 * own private bucket, one bounded step per Alarm: the job Personal MCP wrote first and Home and Storage copied.
 *
 *   backups/<job start>/tables/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a
 *                                                         JSON array (by rowid: its rowid, then its columns; by key:
 *                                                         its columns, in primary-key order)
 *   backups/<job start>/kv/<n:05d>.ndjson.gz              the KV keys, one [key, value] per line (kvSkip set)
 *   backups/<job start>/manifest.json                     written after every part: a prefix without it is incomplete
 *   latest.json                                           {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-10-28T052300Z`). The manifest holds the app's format and
 * schema version, `trigger` for an app with manual backups, each table's CREATE statement and columns (by rowid: its
 * max rowid when the job planned and an AUTOINCREMENT table's sequence; by key: its primary key), each part's rows,
 * bytes and SHA-256, and `excluded` as the app writes it. The layout and the manifest's bytes are what the apps wrote
 * before this module, so their restore tools and verification read old and new backups alike.
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`) and the app's excluded tables, so a table added
 * later is backed up without a change. A job starts daily at the app's minute, and at once when the object has no
 * backup state yet. A store without rows (noDataRows aside) writes no backup, so latest.json keeps naming real data.
 * The first step plans the tables (fewest rows first) and, like every step, reads synchronously until STEP_BYTES: a
 * store that fits is one consistent snapshot, and a larger one adds rows of its biggest tables in later steps (by
 * rowid: up to the max rowid planned, so a row that moves to a new rowid is never read twice). A cursor moves only
 * after its part is stored, so a failed step repeats from there and overwrites the same keys. MAX_ERRORS failed steps
 * in a row fail the job, which starts again FAILED_RETRY_MS later, or at the next daily start after MAX_FAILED_JOBS
 * failed jobs in a row. A job never touches another backup; after its manifest, all but the newest KEEP complete
 * scheduled backups (and, for an app with manual backups, the newest complete manual one) are deleted with every
 * incomplete prefix older than it, from one listing.
 *
 * A manual backup is the same job started at once for an operation run: its manifest and the manifest object's R2
 * metadata say `"trigger": "manual"`, it keeps the daily schedule and the failed-job count as they were, and its end
 * is reported in the transaction that stores it.
 *
 * The job's state lives in the object's KV under `backup`, with the field names the apps always stored, so a job that
 * runs across a release goes on. Logs carry keys, counts and codes only, never row content.
 */
import { drillRecord, provenBackup } from './drill.ts';
import { type CheckedPart, MANIFEST, sha256Hex } from './verify.ts';

export const BACKUP_ROOT = 'backups/';
export const LATEST = 'latest.json';
/** The manifest object's R2 metadata key (and the manifest's field) that says what started the job. */
export const TRIGGER = 'trigger';
/** The KV key of the job's state. */
export const BACKUP_KEY = 'backup';

// Plain literals, not `24 * HOUR_MS` or `4 << 20`: the Workers' bundler keeps a computed top-level constant even when an
// app uses none of this file, and every app that only verifies would carry it.
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Complete scheduled backups kept, the new one included. */
export const BACKUP_KEEP = 30;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const BACKUP_STEP_BYTES = 4_194_304; // 4 MiB
/** While a job runs, the next step comes this soon; after a failed step, BACKUP_ERROR_RETRY_MS. */
export const BACKUP_CONTINUE_MS = 1000;
export const BACKUP_ERROR_RETRY_MS = 60_000;
export const BACKUP_MAX_ERRORS = 3;
export const BACKUP_FAILED_RETRY_MS = HOUR_MS;
export const BACKUP_MAX_FAILED_JOBS = 3;
/** backup_stale: no complete backup for this long, or since the first step while there is none. */
export const BACKUP_STALE_MS = 259_200_000; // 72 hours
const MAX_LIST_PAGES = 10;
/** Where a bucket and its second copy hold files that many backups name (the manifest's `evidence`). */
export const EVIDENCE_ROOT = 'evidence/';

export type BackupPart = CheckedPart;
export type BackupStorage = Pick<DurableObjectStorage, 'sql' | 'kv' | 'transactionSync'>;

export interface StoreTable {
  name: string;
  /** CREATE TABLE as SQLite keeps it. */
  sql: string;
  /** By rowid: `rowid`, then the columns in their order. By key: the columns in their order. */
  columns: string[];
  /** By key: the primary key's columns, in key order. */
  key?: string[];
}
interface RowidCursor extends StoreTable {
  max_rowid: number;
  /** An AUTOINCREMENT table's sqlite_sequence when the job planned (null otherwise): numbers it has handed out. */
  sequence: number | null;
  last: number;
  done: boolean;
  parts: BackupPart[];
}
interface KeyCursor extends StoreTable {
  key: string[];
  /** The primary key of the last row stored; null before the first. */
  last: unknown[] | null;
  done: boolean;
  parts: BackupPart[];
}
type Cursor = RowidCursor | KeyCursor;
interface KvCursor {
  last: string | null;
  done: boolean;
  parts: BackupPart[];
}
interface Job {
  /** The operation run of a manual job; absent for a scheduled one. */
  manual?: string;
  prefix: string;
  started_at: number;
  next_at: number;
  errors: number;
  /** Null until the first step plans the tables. */
  tables: Cursor[] | null;
  /** The KV family's cursor, for an app that backs up its KV. */
  kv?: KvCursor;
}
export interface BackupState {
  /** When the object ran its first job (ms): a first backup's stale time runs from it. */
  since: number | null;
  /** When the next job may start (ms); 0 at once. */
  next_run: number;
  /** Failed scheduled jobs since the last complete scheduled one: a manual job leaves it, as it leaves next_run. */
  failed_jobs: number;
  status: 'never' | 'ok' | 'failed';
  last_backup_at: number | null;
  last_key: string;
  error_code: string;
  job: Job | null;
}
/** What status and Ops report: none of it without the binding. */
export interface BackupFacts {
  status: 'never' | 'ok' | 'failed' | 'running';
  last_backup_at: number | null;
  last_key: string;
  since: number | null;
}
/** What a manual backup decides by, read at the moment of the decision. */
export interface ManualFacts {
  /** The bucket is bound: the deployment's only backup switch. */
  configured: boolean;
  /** No row a backup would hold: a job would write nothing. */
  empty: boolean;
  /** A job, scheduled or manual, is running. */
  active: boolean;
  /** When the last complete backup finished (ms), or null. */
  lastComplete: number | null;
}
/** How a manual job ended, reported in the step that stores its end: counters `rows`, `parts` and `bytes`. */
export interface ManualEnd {
  runId: string;
  succeeded: boolean;
  code: string | null;
  counters: Record<string, number>;
}

/** One app's backup: its format and what it leaves out. Everything else is the shared job's. */
export interface SqlBackupConfig {
  /** The manifest's `format`, e.g. `home-backup-v1`. */
  format: string;
  /** The store's schema version, written into every manifest. */
  schemaVersion: number;
  /** The UTC minute of the day the daily job starts (05:23 → 323). */
  runMinute: number;
  /** Tables a backup leaves out (and a restore does not fill). */
  excludedTables: readonly string[];
  /** The manifest's `excluded`, as the app writes it. */
  excluded: Readonly<Record<string, readonly string[]>>;
  /**
   * How a table's rows are read: `rowid`, up to the max rowid the first step planned, or `key`, by primary key (a
   * WITHOUT ROWID table, or rows a backup filters out that must never collide with a restored one).
   */
  order: 'rowid' | 'key';
  /** By key: SQL a table's rows must match to be in a backup (every row when absent). */
  rowFilters?: Readonly<Record<string, string>>;
  /**
   * Rows a backup holds that are no data, by table, as SQL a row matches (never NULL): they do not make a store
   * non-empty, and a restore deletes them before it loads.
   */
  noDataRows?: Readonly<Record<string, string>>;
  /** The KV keys a backup leaves out; with it, every other KV key is backed up as the `kv` family. */
  kvSkip?: readonly string[];
  /** Manual backups: the manifest says what started the job, and retention keeps the newest manual one. */
  manual?: boolean;
  /**
   * Files the store's rows name under EVIDENCE_ROOT, outside every backup's folder: the app writes each once and never
   * changes it. The manifest lists them, so the second copy holds each once and Storage's retention keeps it there
   * while a backup that stays names it. The app deletes its own bucket's.
   */
  evidence?: (sql: SqlStorage) => readonly BackupPart[];
}

/** Keys, counts and codes only: never row content. */
export function backupLog(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ backup: fields }));
}

/** `2026-10-28T05:23:00Z`: a manifest's times. */
export function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The first `minute` (UTC minute of the day) after `now`; with `skipToday`, not on `now`'s UTC day. */
export function nextDaily(now: number, minute: number, skipToday = false): number {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  let at = day + minute * 60_000;
  if (at <= now || skipToday) at += DAY_MS;
  return at;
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

/** The key of a family's `index`th part (from 1): `<prefix><family>/<index:05d>.ndjson.gz`. */
export function partKey(prefix: string, family: string, index: number): string {
  return `${prefix}${family}/${String(index).padStart(5, '0')}.ndjson.gz`;
}

/** Stores `lines` gzipped under `key`, with the SHA-256 in the object's metadata, and answers the manifest's entry. */
export async function storePart(bucket: R2Bucket, key: string, lines: readonly string[]): Promise<BackupPart> {
  const gzip = new Blob([`${lines.join('\n')}\n`]).stream().pipeThrough(new CompressionStream('gzip'));
  const data = new Uint8Array(await new Response(gzip).arrayBuffer());
  const sha256 = await sha256Hex(data);
  await bucket.put(key, data, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { sha256 } });
  return { key, rows: lines.length, bytes: data.byteLength, sha256 };
}

const total = (parts: readonly BackupPart[], field: 'rows' | 'bytes') =>
  parts.reduce((sum, part) => sum + part[field], 0);

/**
 * After the backup `current`: every complete scheduled backup but the newest `keep` (`current` counts when it is one),
 * every incomplete one older than `current`, and, with `manual` set (an app with manual backups; true when `current` is
 * one), every complete manual backup but the newest. A manifest without the manual metadata is a scheduled backup's.
 * `pinned`, the backup the newest passed restore drill proved (drill.ts provenBackup), is never deleted: until the next
 * drill passes it is the only copy known to restore. contracts/backup-retention-v1 holds this to its cases.
 * One listing of the backups (with the manifests' metadata when `manual` is set) finds them all, so the cleanup costs a
 * few R2 calls however many backups there are.
 */
export async function applyRetention(
  bucket: R2Bucket,
  current: string,
  keep: number,
  manual?: boolean,
  pinned?: string,
): Promise<void> {
  const keys = new Map<string, string[]>();
  const complete = new Set<string>();
  const manuals = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under the backups');
    const listed = await bucket.list({
      prefix: BACKUP_ROOT,
      limit: 1000,
      ...(manual === undefined ? {} : { include: ['customMetadata'] }),
      ...(cursor ? { cursor } : {}),
    });
    for (const { key, customMetadata } of listed.objects) {
      const prefix = key.slice(0, key.indexOf('/', BACKUP_ROOT.length) + 1);
      if (!prefix || prefix >= current) continue;
      keys.set(prefix, [...(keys.get(prefix) ?? []), key]);
      if (key !== prefix + MANIFEST) continue;
      complete.add(prefix);
      if (manual !== undefined && customMetadata?.[TRIGGER] === 'manual') manuals.add(prefix);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  const newest = (prefixes: string[], count: number) => prefixes.sort().reverse().slice(0, count);
  const kept = new Set([
    ...newest(
      [...complete].filter((prefix) => !manuals.has(prefix)),
      manual ? keep : keep - 1,
    ),
    ...newest([...manuals], manual ? 0 : 1),
    ...(pinned === undefined ? [] : [pinned]),
  ]);
  const doomed = [...keys].filter(([prefix]) => !kept.has(prefix));
  const deleted = doomed.flatMap(([, objects]) => objects);
  for (let index = 0; index < deleted.length; index += 1000) await bucket.delete(deleted.slice(index, index + 1000));
  for (const [prefix] of doomed) backupLog({ deleted: prefix });
}

/**
 * Ops' view of a backup: the counter backup_age_seconds and the last backup's time once there is one, the signals
 * backup_stale (critical) and backup_failed (warning, the last job failed). Nothing without the binding.
 */
export function backupOps<S>(
  facts: Pick<BackupFacts, 'status' | 'last_backup_at' | 'since'> | null,
  now: number,
  severity: { critical: S; warning: S },
) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: S; metrics: Record<string, number> }[] = [];
  const last = facts?.last_backup_at ?? null;
  const age = last === null ? null : Math.max(Math.floor((now - last) / 1000), 0);
  if (age !== null) counters.backup_age_seconds = age;
  const since = last ?? facts?.since ?? null;
  if (since !== null && now - since > BACKUP_STALE_MS)
    signals.push({
      code: 'backup_stale',
      severity: severity.critical,
      metrics: age === null ? { has_backup: 0 } : { age_seconds: age, has_backup: 1 },
    });
  if (facts?.status === 'failed') signals.push({ code: 'backup_failed', severity: severity.warning, metrics: {} });
  return { counters, signals, lastBackupAt: last === null ? null : new Date(last).toISOString() };
}

const quoted = (columns: readonly string[]): string => columns.map((column) => `"${column}"`).join(',');

/** Key bounds of a read: rows after `after`, from `from` on, through `through`, each a primary key. */
export interface KeyRange {
  readonly after?: readonly unknown[] | null;
  readonly from?: readonly unknown[];
  readonly through?: readonly unknown[];
}

/** One app's backup job, bound to its config: what the app's backup module exports. */
export interface SqlBackup {
  readonly config: SqlBackupConfig;
  /** Every table of the store but SQLite's, Cloudflare's and the excluded ones, by name. */
  storeTables: (sql: SqlStorage) => StoreTable[];
  /** No row in any table a backup holds but the no-data rows: a new object, which a restore may fill. */
  storeIsEmpty: (sql: SqlStorage) => boolean;
  /** Deletes the no-data rows of an empty store, before a restore fills it. */
  deleteNoDataRows: (sql: SqlStorage) => void;
  /** The SQL a table's rows must match to be in a backup; TRUE for every row. */
  rowFilter: (table: string) => string;
  /** By key: the rows of `table` a backup holds, in primary-key order, within `range`. */
  tableRows: (sql: SqlStorage, table: StoreTable, range?: KeyRange) => Iterable<unknown[]>;
  /** By key: the primary key of a row as tableRows reads it. */
  rowKey: (table: StoreTable, row: readonly unknown[]) => unknown[];
  /** The next daily start after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
  nextRun: (now: number, skipToday?: boolean) => number;
  /** The facts status and Ops report, and when the next step is due: Infinity without the binding. */
  backupStatus: (storage: BackupStorage, bucket: R2Bucket | undefined) => { facts: BackupFacts | null; due: number };
  manualFacts: (storage: BackupStorage, bucket: R2Bucket | undefined) => ManualFacts;
  /**
   * Starts the manual job of the run `runId` at once. Its caller found no job running and the store not empty in the
   * same synchronous transaction, and arms the Alarm.
   */
  startManual: (storage: BackupStorage, runId: string, now: number) => void;
  /** The manual job of `runId` while it is the current job: queued until its first step plans the tables, then running. */
  manualProgress: (storage: BackupStorage, runId: string) => 'queued' | 'running' | null;
  /**
   * Runs the step due at `now`, if any. The caller arms the Alarm for backupStatus().due; `ended` records a manual job's
   * end in the transaction that stores it.
   */
  runBackup: (
    storage: BackupStorage,
    bucket: R2Bucket | undefined,
    now: number,
    ended?: (end: ManualEnd) => void,
  ) => Promise<void>;
}

const rowFilterOf = (config: SqlBackupConfig, table: string): string => config.rowFilters?.[table] ?? 'TRUE';

function storeTables(config: SqlBackupConfig, sql: SqlStorage): StoreTable[] {
  return sql
    .exec<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master
      WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name`,
    )
    .toArray()
    .filter((table) => !config.excludedTables.includes(table.name))
    .map((table) => {
      if (!/^[a-z_][a-z0-9_]*$/.test(table.name)) throw new Error('backup_table_name');
      const info = sql.exec<{ name: string; pk: number }>(`PRAGMA table_info("${table.name}")`).toArray();
      if (config.order === 'rowid')
        return { name: table.name, sql: table.sql, columns: ['rowid', ...info.map((column) => column.name)] };
      const key = info
        .filter((column) => column.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((column) => column.name);
      if (key.length === 0) throw new Error('backup_table_key');
      return { name: table.name, sql: table.sql, columns: info.map((column) => column.name), key };
    });
}

function storeIsEmpty(config: SqlBackupConfig, sql: SqlStorage): boolean {
  const noData = config.noDataRows ?? {};
  return storeTables(config, sql).every(
    (table) =>
      !sql
        .exec(
          `SELECT 1 FROM "${table.name}"
      WHERE ${rowFilterOf(config, table.name)} AND NOT (${noData[table.name] ?? 'FALSE'}) LIMIT 1`,
        )
        .toArray().length,
  );
}

function tableRows(
  config: SqlBackupConfig,
  sql: SqlStorage,
  table: StoreTable,
  range: KeyRange = {},
): Iterable<unknown[]> {
  const columns = table.key ?? [];
  const key = `(${quoted(columns)})`,
    slots = `(${columns.map(() => '?').join(',')})`;
  const bounds: string[] = [],
    values: unknown[] = [];
  for (const [operator, bound] of [
    ['>', range.after],
    ['>=', range.from],
    ['<=', range.through],
  ] as const) {
    if (bound === undefined || bound === null) continue;
    bounds.push(` AND ${key} ${operator} ${slots}`);
    values.push(...bound);
  }
  return sql
    .exec(
      `SELECT ${quoted(table.columns)} FROM "${table.name}" WHERE ${rowFilterOf(config, table.name)}${bounds.join('')}
    ORDER BY ${quoted(columns)}`,
      ...(values as SqlStorageValue[]),
    )
    .raw();
}

const rowKey = (table: StoreTable, row: readonly unknown[]): unknown[] =>
  (table.key ?? []).map((column) => row[table.columns.indexOf(column)]);

const newState = (): BackupState => ({
  since: null,
  next_run: 0,
  failed_jobs: 0,
  status: 'never',
  last_backup_at: null,
  last_key: '',
  error_code: '',
  job: null,
});

const newJob = (config: SqlBackupConfig, now: number, manual?: string): Job => ({
  ...(manual === undefined ? {} : { manual }),
  prefix: `${BACKUP_ROOT}${timestamp(now).replaceAll(':', '')}/`,
  started_at: now,
  next_at: now,
  errors: 0,
  tables: null,
  ...(config.kvSkip === undefined ? {} : { kv: { last: null, done: false, parts: [] } }),
});

function backupStatus(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
): { facts: BackupFacts | null; due: number } {
  if (!bucket) return { facts: null, due: Infinity };
  const state = storage.kv.get<BackupState>(BACKUP_KEY);
  if (!state) return { facts: { status: 'never', last_backup_at: null, last_key: '', since: null }, due: 0 };
  return {
    facts: {
      status: state.job ? 'running' : state.status,
      last_backup_at: state.last_backup_at,
      last_key: state.last_key,
      since: state.since,
    },
    due: state.job ? state.job.next_at : state.next_run,
  };
}

function manualProgress(storage: BackupStorage, runId: string): 'queued' | 'running' | null {
  const job = storage.kv.get<BackupState>(BACKUP_KEY)?.job;
  if (job?.manual !== runId) return null;
  return job.tables === null ? 'queued' : 'running';
}

/**
 * Fixes every table's cursor, fewest rows first, so the small ones share the first step's read. By rowid it fixes
 * each table's max rowid: a row deleted and inserted again gets a new rowid, so read in a later step it could
 * otherwise move past the cursor twice or miss the backup.
 */
function plan(config: SqlBackupConfig, sql: SqlStorage): Cursor[] {
  const sequences = new Map<string, number>();
  if (config.order === 'rowid' && sql.exec("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").toArray().length)
    for (const row of sql.exec<{ name: string; seq: number }>('SELECT name, seq FROM sqlite_sequence'))
      sequences.set(row.name, row.seq);
  return storeTables(config, sql)
    .map((table): { table: Cursor; rows: number } => {
      if (config.order === 'key') {
        const { n } = sql
          .exec<{ n: number }>(`SELECT count(*) AS n FROM "${table.name}" WHERE ${rowFilterOf(config, table.name)}`)
          .one();
        return { table: { ...table, key: table.key ?? [], last: null, done: n === 0, parts: [] }, rows: n };
      }
      const { n, max } = sql
        .exec<{ n: number; max: number }>(`SELECT count(*) AS n, coalesce(max(rowid), 0) AS max FROM "${table.name}"`)
        .one();
      return {
        table: {
          ...table,
          max_rowid: max,
          sequence: sequences.get(table.name) ?? null,
          last: 0,
          done: max === 0,
          parts: [],
        },
        rows: n,
      };
    })
    .sort((a, b) => a.rows - b.rows || (a.table.name < b.table.name ? -1 : 1))
    .map(({ table }) => table);
}

/** A cursor's next rows: by rowid up to the planned max, by key after the last one stored. */
function nextRows(config: SqlBackupConfig, sql: SqlStorage, cursor: Cursor): Iterable<unknown[]> {
  if ('max_rowid' in cursor)
    return sql
      .exec(
        `SELECT ${cursor.columns.map((column) => `"${column}"`).join(',')} FROM "${cursor.name}"
        WHERE rowid > ? AND rowid <= ? ORDER BY rowid`,
        cursor.last,
        cursor.max_rowid,
      )
      .raw();
  return tableRows(config, sql, cursor, { after: cursor.last });
}

/** A family's lines read in one step, and how to record its part (null when it read none) and cursor after. */
interface StepRead {
  readonly lines: string[];
  readonly key: string;
  readonly store: (part: BackupPart | null) => void;
}

/** One step's budget, shared by the families it reads. */
interface Budget {
  bytes: number;
}

/** The KV keys after the last one stored, up to the step's bytes. */
function kvRead(config: SqlBackupConfig, storage: BackupStorage, job: Job, budget: Budget): StepRead | null {
  const kv = job.kv;
  if (!kv || kv.done) return null;
  const lines: string[] = [];
  let last = kv.last;
  let done = true;
  for (const [key, value] of storage.kv.list(last === null ? {} : { startAfter: last })) {
    if (config.kvSkip?.includes(key)) continue;
    if (budget.bytes <= 0) {
      done = false;
      break;
    }
    const line = JSON.stringify([key, value]);
    lines.push(line);
    budget.bytes -= line.length + 1;
    last = key;
  }
  return {
    lines,
    key: partKey(job.prefix, 'kv', kv.parts.length + 1),
    store: (part) => {
      if (part) kv.parts.push(part);
      kv.last = last;
      kv.done = done;
    },
  };
}

/** An open table's next rows, up to the step's bytes. */
function tableRead(
  config: SqlBackupConfig,
  storage: BackupStorage,
  job: Job,
  cursor: Cursor,
  budget: Budget,
): StepRead {
  const lines: string[] = [];
  let last: Cursor['last'] = cursor.last;
  let done = true;
  for (const row of nextRows(config, storage.sql, cursor)) {
    if (budget.bytes <= 0) {
      done = false;
      break;
    }
    const line = rowLine(row);
    lines.push(line);
    budget.bytes -= line.length + 1;
    last = 'max_rowid' in cursor ? (row[0] as number) : rowKey(cursor, row);
  }
  return {
    lines,
    key: partKey(job.prefix, `tables/${cursor.name}`, cursor.parts.length + 1),
    store: (part) => {
      if (part) cursor.parts.push(part);
      cursor.last = last;
      cursor.done = done;
    },
  };
}

/**
 * One step: plans on the first, then reads synchronously (nothing else runs in between) the KV keys and each open
 * table's next rows up to the step's bytes, and stores one part per family it read. A cursor moves only after its part.
 */
async function exportStep(config: SqlBackupConfig, storage: BackupStorage, bucket: R2Bucket, job: Job): Promise<void> {
  job.tables ??= plan(config, storage.sql);
  const budget: Budget = { bytes: BACKUP_STEP_BYTES };
  const reads: StepRead[] = [];
  const kv = kvRead(config, storage, job, budget);
  if (kv) reads.push(kv);
  for (const cursor of job.tables) {
    if (cursor.done || budget.bytes <= 0) continue;
    reads.push(tableRead(config, storage, job, cursor, budget));
  }
  for (const read of reads) read.store(read.lines.length ? await storePart(bucket, read.key, read.lines) : null);
}

/** The manifest's `evidence`: the files' keys under their root, as Watch's backups write them. */
function evidenceOf(files: readonly BackupPart[]) {
  const objects = files.map(({ key, bytes, sha256 }) => {
    if (!key.startsWith(EVIDENCE_ROOT)) throw new Error('evidence_key');
    return { key: key.slice(EVIDENCE_ROOT.length), sha256, bytes };
  });
  return { root: EVIDENCE_ROOT, objects, missing: [] };
}

/** The complete backup's manifest: each table (by name) and the KV family with their parts, rows and bytes. */
function manifestOf(config: SqlBackupConfig, sql: SqlStorage, job: Job, now: number) {
  const trigger = job.manual === undefined ? 'scheduled' : 'manual';
  const tables = [...(job.tables ?? [])]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((table) => ({
      name: table.name,
      sql: table.sql,
      columns: table.columns,
      ...('max_rowid' in table ? { max_rowid: table.max_rowid, sequence: table.sequence } : { key: table.key }),
      rows: total(table.parts, 'rows'),
      bytes: total(table.parts, 'bytes'),
      parts: table.parts,
    }));
  const kv = job.kv && {
    rows: total(job.kv.parts, 'rows'),
    bytes: total(job.kv.parts, 'bytes'),
    parts: job.kv.parts,
  };
  return {
    format: config.format,
    started_at: timestamp(job.started_at),
    created_at: timestamp(now),
    schema_version: config.schemaVersion,
    ...(config.manual ? { [TRIGGER]: trigger } : {}),
    tables,
    ...(kv ? { kv } : {}),
    ...(config.evidence ? { evidence: evidenceOf(config.evidence(sql)) } : {}),
    excluded: config.excluded,
  };
}

/** The step that finishes a job: its store, state, job and time, and the backup a drill proved (kept by retention). */
interface FinishRun {
  readonly sql: SqlStorage;
  readonly state: BackupState;
  readonly job: Job;
  readonly now: number;
  readonly pinned: string | undefined;
}

/** Writes the manifest (it marks the backup complete) and latest.json, then applies retention; answers a manual job's end. */
async function finish(config: SqlBackupConfig, bucket: R2Bucket, run: FinishRun): Promise<ManualEnd | null> {
  const { sql, state, job, now, pinned } = run;
  const trigger = job.manual === undefined ? 'scheduled' : 'manual';
  const manifest = manifestOf(config, sql, job, now);
  const { tables, kv } = manifest;
  const json = { httpMetadata: { contentType: 'application/json' } };
  await bucket.put(
    job.prefix + MANIFEST,
    JSON.stringify(manifest, null, 1),
    config.manual ? { ...json, customMetadata: { [TRIGGER]: trigger } } : json,
  );
  await bucket.put(LATEST, JSON.stringify({ key: job.prefix }), json);
  state.job = null;
  state.status = 'ok';
  state.error_code = '';
  state.last_backup_at = now;
  state.last_key = job.prefix;
  if (job.manual === undefined) {
    state.failed_jobs = 0;
    state.next_run = nextDaily(now, config.runMinute, true);
  }
  const rows = tables.reduce((sum, table) => sum + table.rows, 0) + (kv?.rows ?? 0);
  const parts = [...tables.map((table) => table.parts), ...(kv ? [kv.parts] : [])];
  backupLog({ done: job.prefix, rows, ...(config.manual ? { trigger } : {}) });
  try {
    await applyRetention(bucket, job.prefix, BACKUP_KEEP, config.manual ? job.manual !== undefined : undefined, pinned);
  } catch (error) {
    // The backup is complete; the next one retries the cleanup.
    backupLog({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
  return job.manual === undefined
    ? null
    : {
        runId: job.manual,
        succeeded: true,
        code: null,
        counters: {
          rows,
          parts: parts.reduce((sum, list) => sum + list.length, 0),
          bytes: parts.reduce((sum, list) => sum + total(list, 'bytes'), 0),
        },
      };
}

/** Counts a failed step; at the limit the job fails (a manual one answers its end, a scheduled one is retried). */
function stepFailed(config: SqlBackupConfig, state: BackupState, job: Job, now: number): ManualEnd | null {
  job.errors += 1;
  job.next_at = now + BACKUP_ERROR_RETRY_MS;
  if (job.errors < BACKUP_MAX_ERRORS) return null;
  backupLog({
    failed: 'storage_error',
    prefix: job.prefix,
    ...(config.manual ? { trigger: job.manual === undefined ? 'scheduled' : 'manual' } : {}),
  });
  state.job = null;
  state.status = 'failed';
  state.error_code = 'storage_error';
  if (job.manual !== undefined) return { runId: job.manual, succeeded: false, code: 'storage_error', counters: {} };
  state.failed_jobs += 1;
  state.next_run =
    state.failed_jobs < BACKUP_MAX_FAILED_JOBS ? now + BACKUP_FAILED_RETRY_MS : nextDaily(now, config.runMinute);
  return null;
}

/** The job due now: the running one, or a new one when the daily run is due and the store holds data; null otherwise. */
function dueJob(config: SqlBackupConfig, storage: BackupStorage, state: BackupState, now: number): Job | null {
  if (!state.job) {
    if (state.next_run > now) return null;
    if (storeIsEmpty(config, storage.sql)) {
      state.next_run = nextDaily(now, config.runMinute);
      storage.kv.put(BACKUP_KEY, state);
      return null;
    }
    state.since ??= now;
    state.job = newJob(config, now);
    // Stored before the step awaits R2: a manual start meanwhile finds this job running, and never overwrites it.
    storage.kv.put(BACKUP_KEY, state);
  }
  return state.job.next_at > now ? null : state.job;
}

export function sqlBackup(config: SqlBackupConfig): SqlBackup {
  const nextRun = (now: number, skipToday = false): number => nextDaily(now, config.runMinute, skipToday);

  async function runBackup(
    storage: BackupStorage,
    bucket: R2Bucket | undefined,
    now: number,
    ended?: (end: ManualEnd) => void,
  ): Promise<void> {
    if (!bucket) return;
    const state = storage.kv.get<BackupState>(BACKUP_KEY) ?? newState();
    const job = dueJob(config, storage, state, now);
    if (!job) return;
    const step = job.tables?.every((table) => table.done) === true && (job.kv?.done ?? true) ? 'finish' : 'export';
    let end: ManualEnd | null = null;
    try {
      if (step === 'export') await exportStep(config, storage, bucket, job);
      else {
        const pinned = provenBackup(drillRecord(storage.kv));
        end = await finish(config, bucket, { sql: storage.sql, state, job, now, pinned });
      }
      job.errors = 0;
      job.next_at = now + BACKUP_CONTINUE_MS;
    } catch (error) {
      // R2 failed (or a bug): the step runs again from the parts stored so far.
      backupLog({ error: error instanceof Error ? error.name : 'unknown', step, errors: job.errors + 1 });
      end = stepFailed(config, state, job, now);
    }
    storage.transactionSync(() => {
      storage.kv.put(BACKUP_KEY, state);
      if (end) ended?.(end);
    });
  }

  return {
    config,
    storeTables: (sql) => storeTables(config, sql),
    storeIsEmpty: (sql) => storeIsEmpty(config, sql),
    deleteNoDataRows(sql) {
      const noData = config.noDataRows ?? {};
      for (const table of storeTables(config, sql)) {
        const rows = noData[table.name];
        if (rows !== undefined) sql.exec(`DELETE FROM "${table.name}" WHERE ${rows}`);
      }
    },
    rowFilter: (table) => rowFilterOf(config, table),
    tableRows: (sql, table, range) => tableRows(config, sql, table, range),
    rowKey,
    nextRun,
    backupStatus,
    manualFacts(storage, bucket) {
      const state = storage.kv.get<BackupState>(BACKUP_KEY);
      return {
        configured: bucket !== undefined,
        empty: storeIsEmpty(config, storage.sql),
        active: !!state?.job,
        lastComplete: state?.last_backup_at ?? null,
      };
    },
    startManual(storage, runId, now) {
      const state = storage.kv.get<BackupState>(BACKUP_KEY) ?? newState();
      if (state.job) throw new Error('backup_busy');
      state.since ??= now;
      state.job = newJob(config, now, runId);
      storage.kv.put(BACKUP_KEY, state);
    },
    manualProgress,
    runBackup,
  };
}

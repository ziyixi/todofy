/**
 * The daily backup of a Durable Object's SQLite (and, where the app keeps data there, its KV): what job.ts's job reads
 * there and how the manifest holds it. The job Personal MCP wrote first and Home and Storage copied.
 *
 *   backups/<job start>/tables/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a
 *                                                         JSON array (by rowid: its rowid, then its columns; by key:
 *                                                         its columns, in primary-key order)
 *   backups/<job start>/kv/<n:05d>.ndjson.gz              the KV keys, one [key, value] per line (kvSkip set)
 *
 * The manifest holds the app's format and schema version, `trigger` for an app with manual backups, each table's CREATE
 * statement and columns (by rowid: its max rowid when the job planned and an AUTOINCREMENT table's sequence; by key: its
 * primary key), each part's rows, bytes and SHA-256, and `excluded` as the app writes it. The layout and the manifest's
 * bytes are what the apps wrote before this module, so their restore tools and verification read old and new backups
 * alike.
 *
 * Every table is included but SQLite's own, Cloudflare's (`_cf_*`), `wrangler dev`'s and the app's excluded tables, so a
 * table added later is backed up without a change. A store without rows (noDataRows aside) writes no backup, so latest.json keeps
 * naming real data. The first step plans the tables (fewest rows first) and, like every step, reads synchronously until
 * BACKUP_STEP_BYTES: a store that fits is one consistent snapshot, and a larger one adds rows of its biggest tables in
 * later steps (by rowid: up to the max rowid planned, so a row that moves to a new rowid is never read twice).
 */
import {
  type AppFiles,
  copyFiles,
  EVIDENCE_ROOT,
  type FilesCursor,
  filesCursor,
  FILES_TABLE,
  fileSection,
  pruneFiles,
} from './files.ts';
import {
  type AroundStep,
  BACKUP_STEP_BYTES,
  type BackupClock,
  type BackupJob,
  backupJob,
  type BackupPart,
  type BackupSource,
  type BackupStorage,
  type JobBase,
  type JobState,
  partKey,
  storePart,
  timestamp,
  total,
  TRIGGER,
} from './job.ts';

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
  /** An AUTOINCREMENT table's sqlite_sequence when the job planned. */
  sequence?: number;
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
interface Job extends JobBase {
  /** Null until the first step plans the tables. */
  tables: Cursor[] | null;
  /** The KV family's cursor, for an app that backs up its KV. */
  kv?: KvCursor;
  /** The files' cursor, for an app that names some. */
  files?: FilesCursor;
}
export type BackupState = JobState<Job>;

/** One app's backup: its format and what it leaves out. Everything else is the shared job's. */
export interface SqlBackupConfig {
  /** The manifest's `format`, e.g. `home-backup-v1`. */
  format: string;
  /** The store's schema version, written into every manifest. */
  schemaVersion: number;
  clock: BackupClock;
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
  /** Files the rows name in a bucket of the app's own, which the backup copies and a restore puts back (files.ts). */
  files?: AppFiles;
  around?: AroundStep;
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

const quoted = (columns: readonly string[]): string => columns.map((column) => `"${column}"`).join(',');

/** Key bounds of a read: rows after `after`, from `from` on, through `through`, each a primary key. */
export interface KeyRange {
  readonly after?: readonly unknown[] | null;
  readonly from?: readonly unknown[];
  readonly through?: readonly unknown[];
}

/** One app's backup job, bound to its config: what the app's backup module exports. */
export interface SqlBackup extends BackupJob {
  readonly config: SqlBackupConfig;
  /** Every table of the store but SQLite's, Cloudflare's and the excluded ones, by name. */
  storeTables: (sql: SqlStorage) => StoreTable[];
  /** No row in any table a backup holds but the no-data rows: a new object, which a restore may fill. */
  storeIsEmpty: (sql: SqlStorage) => boolean;
  /** Deletes the no-data rows of an empty store, before a restore fills it. */
  deleteNoDataRows: (sql: SqlStorage) => void;
  /** Deletes every row a backup holds and every row of the tables none does, before a restore takes their place. */
  deleteRows: (sql: SqlStorage) => void;
  /** The SQL a table's rows must match to be in a backup; TRUE for every row. */
  rowFilter: (table: string) => string;
  /** By key: the rows of `table` a backup holds, in primary-key order, within `range`. */
  tableRows: (sql: SqlStorage, table: StoreTable, range?: KeyRange) => Iterable<unknown[]>;
  /** By key: the primary key of a row as tableRows reads it. */
  rowKey: (table: StoreTable, row: readonly unknown[]) => unknown[];
}

/** The tables the app made: SQLite, Cloudflare and `wrangler dev` (Miniflare) keep others in the same store. */
export const APP_TABLES = `type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
  AND name NOT GLOB '__miniflare_*'`;

const rowFilterOf = (config: SqlBackupConfig, table: string): string => config.rowFilters?.[table] ?? 'TRUE';

function storeTables(config: SqlBackupConfig, sql: SqlStorage): StoreTable[] {
  return sql
    .exec<{ name: string; sql: string }>(`SELECT name, sql FROM sqlite_master WHERE ${APP_TABLES} ORDER BY name`)
    .toArray()
    .filter((table) => table.name !== FILES_TABLE && !config.excludedTables.includes(table.name))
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

/**
 * Fixes every table's cursor, fewest rows first, so the small ones share the first step's read. By rowid it fixes
 * each table's max rowid: a row deleted and inserted again gets a new rowid, so read in a later step it could
 * otherwise move past the cursor twice or miss the backup.
 */
function plan(config: SqlBackupConfig, sql: SqlStorage): Cursor[] {
  const sequences = new Map<string, number>();
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").toArray().length)
    for (const row of sql.exec<{ name: string; seq: number }>('SELECT name, seq FROM sqlite_sequence'))
      sequences.set(row.name, row.seq);
  return storeTables(config, sql)
    .map((table): { table: Cursor; rows: number } => {
      if (config.order === 'key') {
        const { n } = sql
          .exec<{ n: number }>(`SELECT count(*) AS n FROM "${table.name}" WHERE ${rowFilterOf(config, table.name)}`)
          .one();
        const sequence = sequences.get(table.name);
        const counted = sequence === undefined ? {} : { sequence };
        return { table: { ...table, ...counted, key: table.key ?? [], last: null, done: n === 0, parts: [] }, rows: n };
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
async function exportStep(config: SqlBackupConfig, job: Job, storage: BackupStorage, bucket: R2Bucket): Promise<void> {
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

const rowsStored = (job: Job): boolean => job.tables?.every((table) => table.done) === true && (job.kv?.done ?? true);

/** The complete backup's manifest: each table (by name) and the KV family with their parts, rows and bytes. */
function manifestOf(config: SqlBackupConfig, sql: SqlStorage, job: Job, now: number) {
  const trigger = job.manual === undefined ? 'scheduled' : 'manual';
  const tables = [...(job.tables ?? [])]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((table) => ({
      name: table.name,
      sql: table.sql,
      columns: table.columns,
      ...('max_rowid' in table ? { max_rowid: table.max_rowid } : { key: table.key }),
      ...(table.sequence === undefined ? {} : { sequence: table.sequence }),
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
    ...(config.files && job.files ? { evidence: fileSection(config.files, job.files, sql) } : {}),
    excluded: config.excluded,
  };
}

export function sqlBackup(config: SqlBackupConfig): SqlBackup {
  const { files } = config;
  const source: BackupSource<Job> = {
    format: config.format,
    families: ({ tables, kv }) =>
      config.kvSkip === undefined || !Array.isArray(tables) ? tables : [...(tables as unknown[]), kv],
    evidence: files !== undefined || config.evidence !== undefined,
    clock: config.clock,
    manual: config.manual,
    empty: (storage) => storeIsEmpty(config, storage.sql),
    start: () => ({
      tables: null,
      ...(config.kvSkip === undefined ? {} : { kv: { last: null, done: false, parts: [] } }),
      ...(files ? { files: filesCursor() } : {}),
    }),
    planned: (job) => job.tables !== null,
    exported: (job) => rowsStored(job) && (job.files?.done ?? true),
    step: (job, storage, bucket) =>
      files && job.files && rowsStored(job)
        ? copyFiles(files, job.files, storage, bucket)
        : exportStep(config, job, storage, bucket),
    ...(files ? { retained: pruneFiles } : {}),
    manifest: (job, now, storage) => manifestOf(config, storage.sql, job, now),
    parts: (job) => [...(job.tables ?? []).flatMap((table) => table.parts), ...(job.kv?.parts ?? [])],
    around: config.around,
  };
  return {
    ...backupJob(source),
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
    deleteRows(sql) {
      for (const { name } of storeTables(config, sql))
        sql.exec(`DELETE FROM "${name}" WHERE ${rowFilterOf(config, name)}`);
      const names = sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE ${APP_TABLES}`).toArray();
      for (const { name } of names) if (config.excludedTables.includes(name)) sql.exec(`DELETE FROM "${name}"`);
    },
    rowFilter: (table) => rowFilterOf(config, table),
    tableRows: (sql, table, range) => tableRows(config, sql, table, range),
    rowKey,
  };
}

/**
 * The daily backup of a D1 database, including the tables and manifest layout configured by each application.
 *
 *   backups/<job start>/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a JSON array
 *                                                  of its columns, in primary-key or rowid order
 *
 * The manifest holds the app's format and, in the app's own section (Todofy's: in the manifest itself), the newest applied
 * migration, what the app reads to tell that rows changed while the job ran (once when it plans, once when it ends) and
 * each table with its columns, key and parts, in the order a restore loads them; then, for an app whose rows name files in
 * a bucket of its own, `files`: their texts as one more family, read last, so every file of a row that was read is looked
 * for.
 *
 * A D1 database has no snapshot a Worker could hold open, and the owner's edits go on while a job runs: a page reads the
 * rows after the last key stored, so each row is read once, and one written behind the cursor waits for the next day. With
 * `order: 'rowid'` one batch fixes every table's newest row first, and no later row is read: rows of different tables that
 * name each other were all there at that moment.
 */
import { limitedD1 } from '@ziyixi/worker-kit/d1';
import {
  type AroundStep,
  BACKUP_STEP_BYTES,
  type BackupClock,
  type BackupJob,
  backupJob,
  type BackupPart,
  type JobBase,
  partKey,
  storePart,
  timestamp,
  total,
} from './job.ts';

export interface D1Table {
  readonly name: string;
  /** Every column a restore needs, in the parts' order. */
  readonly columns: readonly string[];
  /** The primary key, among the columns. */
  readonly key: readonly string[];
  /** SQL a row must match to be in a backup; every row when absent. */
  readonly where?: string;
  /** Rows a page reads, for a table of long rows: D1 holds a page's rows at once. PAGE_ROWS when absent. */
  readonly pageRows?: number;
}

/** What one read of a table or of the files gives: whole lines, and where the next read goes on. */
export interface D1Page {
  /** Each row as a JSON array: a table's in its columns' order. */
  readonly rows: readonly string[];
  readonly last: readonly unknown[] | null;
  readonly bytes: number;
  /** No row is left after this page. */
  readonly end: boolean;
}

/** The files an app's rows name, as lines the app reads itself. */
export interface D1Files {
  /** Their folder in a backup, e.g. `bodies`. */
  readonly name: string;
  /** The lines after `last` (null at first), about PAGE_BYTES of them, for the job that started at `started` (ms). */
  readonly read: (last: readonly unknown[] | null, started: number) => Promise<D1Page>;
}

/** One app's backup: its format, its tables and its declared job. */
export interface D1BackupConfig {
  /** The manifest's `format`, e.g. `links-backup-v1`. */
  readonly format: string;
  /** The manifest's member that holds the schema version, the change marks and the tables; the manifest when absent. */
  readonly section?: string;
  readonly clock: BackupClock;
  /** In restore order: a table is read before the ones that refer to its rows. */
  readonly tables: readonly D1Table[];
  /**
   * How the rows are read: by primary key, or by rowid up to the newest one when the job planned, for tables that have
   * rowids and never lose a row.
   */
  readonly order?: 'key' | 'rowid';
  readonly files?: D1Files;
  /** Complete daily backups kept, when more than the kit's BACKUP_KEEP; with `expires`, exactly as many. */
  readonly keep?: number;
  /** The rows or files may not outlive the kept backups (job.ts BackupSource). */
  readonly expires?: boolean;
  /** The section's member with the change marks, and how one is read; absent when no row changes while a job runs. */
  readonly changes?: { readonly field: string; readonly read: (db: D1Database) => Promise<unknown> };
  readonly around?: AroundStep;
}

/** How far the job read a family of rows. */
interface Read {
  readonly name: string;
  /** The key (or the rowid) of the last row stored; null before the first. */
  last: readonly unknown[] | null;
  done: boolean;
  parts: BackupPart[];
}
/** A table as the release that planned the job named it. */
interface Cursor extends D1Table, Read {
  readonly name: string;
  /** By rowid: the newest row when the job planned; 0 without one. */
  readonly max_rowid?: number;
}
interface Job extends JobBase {
  schema_version: string;
  changes: unknown;
  /** Missing until the first step plans the tables. */
  tables?: Cursor[];
  files?: Read;
}

// Plain literals: job.ts says why.
/** Rows a page reads, and the bytes of row JSON it may hold: its first row is read whatever its size. */
const PAGE_ROWS = 1000;
const PAGE_BYTES = 524_288; // 512 KiB

/**
 * The rows after the cursor's. SQLite writes each row's JSON, so the Worker only joins the lines. The window runs in key
 * order and stops at the LIMIT; D1 counts each row it reads about three times (the table, the window, the subquery).
 */
async function readPage(db: D1Database, cursor: Cursor, last: Cursor['last']): Promise<D1Page> {
  const { name, columns, key, where, pageRows = PAGE_ROWS, max_rowid: newestRow } = cursor;
  const order = newestRow === undefined ? key : ['rowid'];
  const keys = order.join(',');
  const row = `json_array(${columns.join(',')})`;
  const range = [
    ...(last === null ? [] : [`(${keys})>(${order.map(() => '?').join(',')})`]),
    ...(newestRow === undefined ? [] : ['rowid<=?']),
    ...(where === undefined ? [] : [`(${where})`]),
  ];
  const { results } = await db
    .prepare(
      `SELECT * FROM (SELECT ${order.map((column, index) => `${column} AS _k${String(index)}`).join(',')},${row} AS _row,
        row_number() OVER w AS _n,sum(length(CAST(${row} AS BLOB))+1) OVER w AS _bytes
      FROM ${name} ${range.length ? `WHERE ${range.join(' AND ')}` : ''}
      WINDOW w AS (ORDER BY ${keys} ROWS UNBOUNDED PRECEDING) ORDER BY ${keys} LIMIT ?) WHERE _n=1 OR _bytes<=?`,
    )
    .bind(...(last ?? []), ...(newestRow === undefined ? [] : [newestRow]), pageRows, PAGE_BYTES)
    .all();
  const newest = results.at(-1);
  return {
    rows: results.map((result) => result._row as string),
    last: newest ? order.map((_, index) => newest[`_k${String(index)}`]) : last,
    bytes: (newest?._bytes as number | undefined) ?? 0,
    // A page cut short by its rows or bytes may have rows after it: only the newest planned row, or an empty page, ends
    // the table.
    end: newest === undefined || newest._k0 === newestRow,
  };
}

/** The newest rowid of each table, all at one moment; undefined for a backup in key order. */
async function newestRows(db: D1Database, { order, tables }: D1BackupConfig): Promise<number[] | undefined> {
  if (order !== 'rowid') return undefined;
  const answers = await db.batch<{ n: number | null }>(
    tables.map((table) => db.prepare(`SELECT max(rowid) AS n FROM ${table.name}`)),
  );
  return answers.map(({ results }) => results[0]?.n ?? 0);
}

async function plan(db: D1Database, config: D1BackupConfig, job: Job): Promise<Cursor[]> {
  const migration = await db
    .prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1')
    .first<{ name: string }>();
  job.schema_version = migration?.name ?? '';
  job.changes = (await config.changes?.read(db)) ?? null;
  const newest = await newestRows(db, config);
  return config.tables.map((table, index) => ({
    ...table,
    ...(newest && { max_rowid: newest[index] ?? 0 }),
    last: null,
    done: newest?.[index] === 0,
    parts: [],
  }));
}

/** Pages of the tables still open, then of the files, into one part each, until the step's bytes are spent. */
async function exportStep(db: D1Database, config: D1BackupConfig, job: Job, bucket: R2Bucket): Promise<void> {
  let bytes = BACKUP_STEP_BYTES;
  const read = (family: Read | Cursor, last: Read['last']): Promise<D1Page> => {
    if ('columns' in family) return readPage(db, family, last);
    if (!config.files) throw new Error('backup_files_gone');
    return config.files.read(last, job.started_at);
  };
  for (const cursor of open(job)) {
    if (cursor.done || bytes <= 0) continue;
    const lines: string[] = [];
    let last = cursor.last;
    let done = false;
    while (!done && bytes > 0) {
      const page = await read(cursor, last);
      lines.push(...page.rows);
      bytes -= page.bytes;
      last = page.last;
      done = page.end;
    }
    if (lines.length) {
      const key = partKey(job.prefix, cursor.name, cursor.parts.length + 1);
      cursor.parts.push(await storePart(bucket, key, lines));
    }
    cursor.last = last;
    cursor.done = done;
  }
}

const open = (job: Job): (Read | Cursor)[] => [...(job.tables ?? []), ...(job.files ? [job.files] : [])];

async function manifestOf(db: D1Database, config: D1BackupConfig, job: Job, now: number): Promise<object> {
  const { changes, section } = config;
  const content = {
    schema_version: job.schema_version,
    ...(changes && { [changes.field]: { start: job.changes, end: await changes.read(db) } }),
    tables: (job.tables ?? []).map(({ name, columns, key, max_rowid, parts }) => ({
      name,
      columns,
      key,
      ...(max_rowid === undefined ? {} : { max_rowid }),
      rows: total(parts, 'rows'),
      bytes: total(parts, 'bytes'),
      parts,
    })),
    ...(job.files && {
      files: {
        name: job.files.name,
        rows: total(job.files.parts, 'rows'),
        bytes: total(job.files.parts, 'bytes'),
        parts: job.files.parts,
      },
    }),
  };
  return {
    format: config.format,
    started_at: timestamp(job.started_at),
    created_at: timestamp(now),
    ...(section === undefined ? content : { [section]: content }),
  };
}

/** A silent database must not hold an Alarm. The same bound applies while restoring it. */
export const backupDatabase = (db: D1Database) => limitedD1(db, 30_000);

export function d1Backup(bound: D1Database, config: D1BackupConfig): BackupJob {
  const db = backupDatabase(bound);
  return backupJob<Job>({
    format: config.format,
    families: (manifest) => {
      const content = config.section === undefined ? manifest : manifest[config.section];
      const section = content as { tables?: unknown; files?: unknown } | null | undefined;
      if (section?.files === undefined || !Array.isArray(section.tables)) return section?.tables;
      return [...(section.tables as unknown[]), section.files];
    },
    clock: config.clock,
    keep: config.keep,
    expires: config.expires,
    manual: true,
    empty: () => false,
    start: () => ({ schema_version: '', changes: null }),
    planned: (job) => job.tables !== undefined,
    exported: (job) => open(job).every((family) => family.done),
    async step(job, _storage, bucket) {
      if (job.tables === undefined) {
        job.tables = await plan(db, config, job);
        if (config.files) job.files = { name: config.files.name, last: null, done: false, parts: [] };
      }
      await exportStep(db, config, job, bucket);
    },
    manifest: (job, now) => manifestOf(db, config, job, now),
    parts: (job) => open(job).flatMap((family) => family.parts),
    around: config.around,
  });
}

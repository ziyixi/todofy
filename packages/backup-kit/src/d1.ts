/**
 * The daily backup of a D1 database: what job.ts's job reads there and how the manifest holds it. The jobs of Links and
 * Tasks, which were two copies of one.
 *
 *   backups/<job start>/<table>/<n:05d>.ndjson.gz  one gzip part per table and step; a line is one row as a JSON array
 *                                                  of its columns, in primary-key order
 *
 * The manifest holds the app's format and, in the app's own section, the newest applied migration, what the app reads to
 * tell that rows changed while the job ran (once when it plans, once when it ends) and each table with its columns, key
 * and parts, in the order a restore loads them.
 *
 * A D1 database has no snapshot a Worker could hold open, and the owner's edits go on while a job runs: a page reads the
 * rows after the last key stored, so each row is read once, and one written behind the cursor waits for the next day.
 */
import {
  type AroundStep,
  BACKUP_STEP_BYTES,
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
}

/** One app's backup: its format, its tables and when it runs. */
export interface D1BackupConfig {
  /** The manifest's `format`, e.g. `links-backup-v1`. */
  readonly format: string;
  /** The manifest's member that holds the schema version, the change marks and the tables. */
  readonly section: string;
  /** The UTC minute of the day the daily job starts (05:25 → 325). */
  readonly runMinute: number;
  /** In restore order: a table is read before the ones that refer to its rows. */
  readonly tables: readonly D1Table[];
  /** The section's member with the change marks, and how one is read. */
  readonly changes: { readonly field: string; readonly read: (db: D1Database) => Promise<unknown> };
  readonly around?: AroundStep;
}

interface Cursor {
  /** The table as the release that planned the job named it. */
  readonly name: string;
  readonly columns: readonly string[];
  readonly key: readonly string[];
  /** The key of the last row stored; null before the first. */
  last: readonly unknown[] | null;
  done: boolean;
  parts: BackupPart[];
}
interface Job extends JobBase {
  schema_version: string;
  changes: unknown;
  /** Null until the first step plans the tables. */
  tables: Cursor[] | null;
}

// Plain literals: job.ts says why.
/** Rows a page reads, and the bytes of row JSON it may hold: its first row is read whatever its size. */
const PAGE_ROWS = 1000;
const PAGE_BYTES = 524_288; // 512 KiB

interface Page {
  /** Each row as a JSON array in the columns' order. */
  readonly rows: readonly string[];
  readonly last: readonly unknown[] | null;
  readonly bytes: number;
}

/**
 * The rows after the cursor's. SQLite writes each row's JSON, so the Worker only joins the lines. The window runs in key
 * order and stops at the LIMIT; D1 counts each row it reads about three times (the table, the window, the subquery).
 */
async function readPage(db: D1Database, { name, columns, key }: Cursor, last: Cursor['last']): Promise<Page> {
  const keys = key.join(',');
  const row = `json_array(${columns.join(',')})`;
  const after = last === null ? '' : `WHERE (${keys})>(${key.map(() => '?').join(',')})`;
  const { results } = await db
    .prepare(
      `SELECT * FROM (SELECT ${keys},${row} AS _row,row_number() OVER w AS _n,
        sum(length(CAST(${row} AS BLOB))+1) OVER w AS _bytes
      FROM ${name} ${after} WINDOW w AS (ORDER BY ${keys} ROWS UNBOUNDED PRECEDING)
      ORDER BY ${keys} LIMIT ?) WHERE _n=1 OR _bytes<=?`,
    )
    .bind(...(last ?? []), PAGE_ROWS, PAGE_BYTES)
    .all();
  const newest = results.at(-1);
  return {
    rows: results.map((result) => result._row as string),
    last: newest ? key.map((column) => newest[column]) : last,
    bytes: (newest?._bytes as number | undefined) ?? 0,
  };
}

async function plan(db: D1Database, config: D1BackupConfig, job: Job): Promise<void> {
  const migration = await db
    .prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1')
    .first<{ name: string }>();
  job.schema_version = migration?.name ?? '';
  job.changes = await config.changes.read(db);
  job.tables = config.tables.map((table) => ({ ...table, last: null, done: false, parts: [] }));
}

/** Pages of the tables still open into one part each, until the step's bytes are spent. */
async function exportStep(db: D1Database, bucket: R2Bucket, job: Job): Promise<void> {
  let bytes = BACKUP_STEP_BYTES;
  for (const cursor of job.tables ?? []) {
    if (cursor.done || bytes <= 0) continue;
    const lines: string[] = [];
    let last = cursor.last;
    let done = false;
    while (!done && bytes > 0) {
      const page = await readPage(db, cursor, last);
      lines.push(...page.rows);
      bytes -= page.bytes;
      last = page.last;
      // A page cut short by its rows or bytes may have rows after it: only an empty one ends the table.
      done = page.rows.length === 0;
    }
    if (lines.length) {
      const key = partKey(job.prefix, cursor.name, cursor.parts.length + 1);
      cursor.parts.push(await storePart(bucket, key, lines));
    }
    cursor.last = last;
    cursor.done = done;
  }
}

async function manifestOf(db: D1Database, config: D1BackupConfig, job: Job, now: number): Promise<object> {
  const end = await config.changes.read(db);
  return {
    format: config.format,
    started_at: timestamp(job.started_at),
    created_at: timestamp(now),
    [config.section]: {
      schema_version: job.schema_version,
      [config.changes.field]: { start: job.changes, end },
      tables: (job.tables ?? []).map(({ name, columns, key, parts }) => ({
        name,
        columns,
        key,
        rows: total(parts, 'rows'),
        bytes: total(parts, 'bytes'),
        parts,
      })),
    },
  };
}

export function d1Backup(db: D1Database, config: D1BackupConfig): BackupJob {
  return backupJob<Job>({
    runMinute: config.runMinute,
    manual: true,
    empty: () => false,
    start: () => ({ schema_version: '', changes: null, tables: null }),
    planned: (job) => job.tables !== null,
    exported: (job) => job.tables?.every((table) => table.done) === true,
    async step(job, _storage, bucket) {
      if (job.tables === null) await plan(db, config, job);
      await exportStep(db, bucket, job);
    },
    manifest: (job, now) => manifestOf(db, config, job, now),
    parts: (job) => (job.tables ?? []).flatMap((table) => table.parts),
    around: config.around,
  });
}

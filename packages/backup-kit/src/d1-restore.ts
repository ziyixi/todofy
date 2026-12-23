/**
 * The way back of a D1 database that d1.ts backed up: `d1StoreHost` (d1-store.ts) runs it, nobody starts it by hand. It
 * can only ever fill an empty database. A restore begins with one transaction that makes the table `restore_running` and
 * fails when any table of the database has a row (but the ones a migration wrote, `seeds`), so whatever a look found
 * before, a database with data is never written to. While that table is there the database is half restored and the app
 * does not serve; the transaction that ends the restore drops it. It names the backup, so an object that lost its own
 * state goes on with the same one.
 *
 * Each step reads the manifest and loads the next parts, checked against their SHA-256 and rows. A part goes in as a few
 * statements of about CHUNK_BYTES, every one in a transaction with a comparison of each loaded row to its line, value for
 * value. A row that is there already is left alone: a step whose answer was lost runs again. No trigger fires for a
 * loaded row, because the rows it would write are in the backup too: each transaction drops the table's triggers and
 * makes them again as they were.
 */
import { backupDatabase, type D1BackupConfig } from './d1.ts';
import { partKey } from './job.ts';
import {
  backupPrefix,
  partLines,
  RESTORE_CONTINUE_MS,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  RESTORE_STEP_BYTES,
  RESTORE_STEP_PARTS,
} from './restore.ts';
import { type CheckedPart, MANIFEST, manifestParts, MAX_MANIFEST_BYTES } from './verify.ts';

/** The table that is there while a restore runs: its one row names the backup. */
export const RESTORE_TABLE = 'restore_running';
/** A failed restore goes on, and a backup this release cannot read is looked at again, this long after it. */
export const D1_RESTORE_AGAIN_MS = 3_600_000;
/** Rows of one statement: D1 takes a text of at most 2 MB, which one row alone may be. */
const CHUNK_BYTES = 1_000_000;

export interface D1RestoreConfig {
  /**
   * The rows migrations write, by table: SQL that matches them as long as the app has not changed them. They are no data:
   * a database that holds nothing else is empty, and they make way for the backup's rows of their table.
   */
  readonly seeds?: Readonly<Record<string, string>>;
  /** Retired table names and the migrations that removed them. Only older backups can contain these. */
  readonly retiredTables?: Readonly<Record<string, string>>;
  /**
   * SQL once every row is in, in the transaction that ends the restore, with no trigger firing: tables a backup leaves
   * out because others tell what is in them, and rows of a moment later than the rest.
   */
  readonly finish?: (section: D1Section) => readonly string[];
}

/** A table of a manifest (d1.ts manifestOf). */
interface SavedTable {
  readonly name: string;
  readonly columns: readonly string[];
  readonly key: readonly string[];
  readonly rows: number;
  readonly parts: readonly CheckedPart[];
}
/** The manifest's part about the database, the app's own members with it. */
export interface D1Section {
  readonly schema_version: string;
  readonly tables: readonly SavedTable[];
  readonly [member: string]: unknown;
}

/** How far a restore is, in the object's KV. */
export interface D1RestoreState {
  readonly backup: string;
  readonly phase: 'running' | 'failed' | 'done';
  readonly started_at: number;
  readonly finished_at: number | null;
  /** The next part to load. */
  readonly next: { readonly table: number; readonly part: number };
  /** Rows loaded and compared. */
  readonly rows: number;
  readonly next_at: number;
  readonly errors: number;
  readonly error_code: string;
}

/** What a database shows of itself. */
export interface D1Look {
  /** The backup a restore is loading; null when none runs. */
  readonly restoring: string | null;
  /** No table has a row but the migrations' own. */
  readonly empty: boolean;
}

/** `backup_not_found` and `backup_empty` say that there is nothing to restore. */
export type D1RestoreRefusal =
  'backup_not_found' | 'backup_empty' | 'backup_unreadable' | 'backup_unsupported' | 'part_missing';

export interface D1Restore {
  look(): Promise<D1Look>;
  /** Closes the empty database for the restore of the newest backup, or says why not. Rejects when a row is there. */
  start(bucket: R2Bucket, now: number): Promise<D1RestoreState | D1RestoreRefusal>;
  /** The state of a restore found under way. */
  resume(backup: string, now: number): D1RestoreState;
  step(state: D1RestoreState, bucket: R2Bucket, now: number): Promise<D1RestoreState>;
}

const failure = (code: string): Error => Object.assign(new Error(code), { code });

const NAME = /^[a-z_][a-z0-9_]*$/u;
/** The platform's tables and wrangler's own. */
const PLATFORM = /^(?:_cf_|sqlite_|d1_|__)/u;

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && NAME.test(item));
const isTable = (value: unknown): boolean => {
  const { name, columns, key } = value as Partial<Record<string, unknown>>;
  return strings([name]) && strings(columns) && strings(key) && key.every((column) => columns.includes(column));
};

async function tableNames(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`).all<{ name: string }>();
  return results.map(({ name }) => name).filter((name) => !PLATFORM.test(name));
}

/** SQL that is 1 when one of the tables has a row that is no seed, else 0. */
function anyRow(tables: readonly string[], seeds: Readonly<Record<string, string>>): string {
  const looks = tables.map((table) => {
    const seed = seeds[table];
    return `EXISTS (SELECT 1 FROM "${table}"${seed === undefined ? '' : ` WHERE NOT (${seed})`})`;
  });
  return looks.length === 0 ? '0' : `(${looks.join(' OR ')})`;
}

async function lookInto(db: D1Database, seeds: Readonly<Record<string, string>>): Promise<D1Look> {
  const names = await tableNames(db);
  const tables = names.filter((name) => name !== RESTORE_TABLE);
  const restoring = names.includes(RESTORE_TABLE) ? `(SELECT backup FROM ${RESTORE_TABLE})` : 'NULL';
  const seen = await db
    .prepare(`SELECT ${restoring} AS restoring, ${anyRow(tables, seeds)} AS found`)
    .first<{ restoring: string | null; found: number }>();
  return { restoring: seen?.restoring ?? null, empty: seen?.found !== 1 };
}

/**
 * Whether a Worker may use its D1, before a request that reads or writes: at once when the database has data and no
 * restore runs, which then holds for the isolate, else as the object that keeps the database's `d1StoreHost` answers. A
 * Worker in service so asks its database once and the object never.
 */
export function d1Gate(seeds: Readonly<Record<string, string>> = {}) {
  let filled = false;
  return async (db: D1Database, ask: () => Promise<boolean>): Promise<boolean> => {
    if (filled) return true;
    const { restoring, empty } = await lookInto(backupDatabase(db), seeds);
    if (restoring !== null || empty) {
      const ready = await ask();
      return restoring === null && ready;
    }
    filled = true;
    return true;
  };
}

interface Trigger {
  readonly name: string;
  readonly table: string;
  readonly sql: string;
}
async function triggersOf(db: D1Database): Promise<Trigger[]> {
  const { results } = await db
    .prepare(`SELECT name, tbl_name AS "table", sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY rowid`)
    .all<{ name: string; table: string; sql: string }>();
  return results;
}

/** Runs the statements in one transaction in which none of the triggers fires. */
async function quietly(
  db: D1Database,
  triggers: readonly Trigger[],
  statements: readonly D1PreparedStatement[],
): Promise<D1Result<Record<string, unknown>>[]> {
  const answers = await db.batch<Record<string, unknown>>([
    ...triggers.map(({ name }) => db.prepare(`DROP TRIGGER "${name}"`)),
    ...statements,
    ...triggers.map(({ sql }) => db.prepare(sql)),
  ]);
  return answers.slice(triggers.length, triggers.length + statements.length);
}

const encoder = new TextEncoder();
/** The lines as JSON arrays of lines, each of about CHUNK_BYTES. */
function* chunksOf(lines: readonly string[]): Generator<{ readonly text: string; readonly rows: number }> {
  let chunk: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = encoder.encode(line).byteLength + 1;
    if (chunk.length > 0 && bytes + size > CHUNK_BYTES) {
      yield { text: `[${chunk.join(',')}]`, rows: chunk.length };
      chunk = [];
      bytes = 0;
    }
    chunk.push(line);
    bytes += size;
  }
  if (chunk.length > 0) yield { text: `[${chunk.join(',')}]`, rows: chunk.length };
}

/** Loads a part's lines and compares each with the row it became. */
async function loadLines(
  db: D1Database,
  { name, columns, key }: SavedTable,
  triggers: readonly Trigger[],
  lines: readonly string[],
): Promise<void> {
  const values = columns.map((_, index) => `value ->> ${String(index)}`);
  const insert = `INSERT INTO ${name} (${columns.join(', ')})
    SELECT ${values.join(', ')} FROM json_each(?1) WHERE TRUE ON CONFLICT DO NOTHING`;
  const same = key.map((column) => `t.${column} = j.value ->> ${String(columns.indexOf(column))}`);
  const compare = `SELECT count(*) AS n FROM json_each(?1) AS j CROSS JOIN ${name} AS t ON ${same.join(' AND ')}
    WHERE json_array(${columns.map((column) => `t.${column}`).join(', ')}) = j.value`;
  const own = triggers.filter(({ table }) => table === name);
  for (const { text, rows } of chunksOf(lines)) {
    const [, compared] = await quietly(db, own, [db.prepare(insert).bind(text), db.prepare(compare).bind(text)]);
    if (compared?.results[0]?.['n'] !== rows) throw failure('rows_mismatch');
  }
}

async function keysUnder(bucket: R2Bucket, prefix: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor });
    for (const { key } of page.objects) keys.add(key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return keys;
}

const MISSING_SCHEMA = /no such (?:table|column)/iu;

/** One app's database, its backup's format and what its restore adds. */
interface Target {
  readonly db: D1Database;
  readonly backup: D1BackupConfig;
  readonly config: D1RestoreConfig;
}

/** The database's part of a backup's manifest, or what is wrong with it. */
async function readSection(
  { db, backup, config }: Target,
  bucket: R2Bucket,
  prefix: string,
): Promise<D1Section | D1RestoreRefusal> {
  const object = await bucket.get(prefix + MANIFEST);
  // A pointer was found. A missing manifest cannot establish that the account is new.
  if (object === null) return 'backup_unreadable';
  if (object.size > MAX_MANIFEST_BYTES) {
    await object.body.cancel();
    return 'backup_unreadable';
  }
  const sectionOf = (manifest: unknown): D1Section | undefined => {
    const content = manifest as Record<string, unknown>;
    return (backup.section === undefined ? content : content[backup.section]) as D1Section | undefined;
  };
  const text = await object.text();
  if (typeof manifestParts(text, prefix, backup.format, (manifest) => sectionOf(manifest)?.tables) === 'string')
    return 'backup_unreadable';
  const section = sectionOf(JSON.parse(text));
  // Files that rows name are in no table: this restore does not put them back.
  const whole = section?.files === undefined && typeof section?.schema_version === 'string';
  if (!whole || !section.tables.every(isTable)) return 'backup_unsupported';
  if (
    !section.tables.every((table) =>
      table.parts.every((part, number) => part.key === partKey(prefix, table.name, number + 1)),
    )
  )
    return 'backup_unsupported';
  const applied = (await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>()).results.map(
    (row) => row.name,
  );
  const migration = applied.indexOf(section.schema_version);
  if (migration < 0) return 'backup_unsupported';
  // Skip only a table removed after this particular backup. A current snapshot must be complete.
  const tables = section.tables.filter(({ name }) => {
    const removed = config.retiredTables?.[name];
    return removed === undefined || applied.indexOf(removed) <= migration;
  });
  if (!matchesLayout(tables, backup.tables, migration === applied.length - 1)) return 'backup_unsupported';
  return { ...section, tables };
}

/** A previous migration may lack later tables and columns. Keys and restore order must still agree. */
function matchesLayout(saved: readonly SavedTable[], declared: D1BackupConfig['tables'], current: boolean): boolean {
  const ordered = (names: readonly string[], allowed: readonly string[]) => {
    if (current && names.length !== allowed.length) return false;
    let previous = -1;
    for (const name of names) {
      const index = allowed.indexOf(name);
      if (index <= previous) return false;
      previous = index;
    }
    return true;
  };
  if (
    !saved.length ||
    !ordered(
      saved.map((table) => table.name),
      declared.map((table) => table.name),
    )
  )
    return false;
  return saved.every((table) => {
    const found = declared.find((d) => d.name === table.name);
    return found !== undefined && found.key.join() === table.key.join() && ordered(table.columns, found.columns);
  });
}

/** Whether this release's migrations made every table and column of the backup. */
async function fits(db: D1Database, { tables }: D1Section): Promise<boolean> {
  try {
    await db.batch(tables.map(({ name, columns }) => db.prepare(`SELECT ${columns.join(', ')} FROM ${name} LIMIT 0`)));
    return true;
  } catch (error) {
    if (error instanceof Error && MISSING_SCHEMA.test(error.message)) return false;
    throw error;
  }
}

/** The one place that decides: the table is made only when, in the same transaction, no row is there. */
async function close({ db, config: { seeds = {} } }: Target, prefix: string, { tables }: D1Section): Promise<void> {
  const filled = tables.filter(({ rows }) => rows > 0).map(({ name }) => name);
  const found = anyRow(await tableNames(db), seeds);
  await quietly(db, await triggersOf(db), [
    db.prepare(`CREATE TABLE ${RESTORE_TABLE} (backup TEXT NOT NULL, found INTEGER NOT NULL CHECK (found = 0))`),
    db.prepare(`INSERT INTO ${RESTORE_TABLE} SELECT ?, ${found}`).bind(prefix),
    ...filled.flatMap((name) => (seeds[name] === undefined ? [] : [db.prepare(`DELETE FROM ${name}`)])),
  ]);
}

/** Every row of the backup is in: the app's own last SQL, and the database is open again. */
async function open({ db, config }: Target, section: D1Section): Promise<void> {
  const counts = await db.batch<{ n: number }>(
    section.tables.map(({ name }) => db.prepare(`SELECT count(*) AS n FROM ${name}`)),
  );
  if (
    section.tables.some(({ name, rows }, index) => {
      // A migration's default remains when the backup contains no replacement.
      if (rows === 0 && config.seeds?.[name] !== undefined) return false;
      return counts[index]?.results[0]?.n !== rows;
    })
  )
    throw failure('rows_mismatch');
  const last = (config.finish?.(section) ?? []).map((statement) => db.prepare(statement));
  await quietly(db, await triggersOf(db), [...last, db.prepare(`DROP TABLE ${RESTORE_TABLE}`)]);
}

/** Loads the next parts, `advanced` hears of each; true when that was the last and the database is open again. */
async function load(
  target: Target,
  bucket: R2Bucket,
  { backup: prefix, next: from }: D1RestoreState,
  advanced: (next: D1RestoreState['next'], rows: number) => void,
): Promise<boolean> {
  const section = await readSection(target, bucket, prefix);
  if (typeof section === 'string') throw failure(section);
  const triggers = await triggersOf(target.db);
  let budget = RESTORE_STEP_BYTES;
  let parts = 0;
  const left = section.tables.flatMap((saved, table) =>
    saved.parts.map((part, index) => ({ saved, part, next: { table, part: index + 1 } })),
  );
  for (const { saved, part, next } of left) {
    if (next.table < from.table || (next.table === from.table && next.part <= from.part)) continue;
    if (budget <= 0 || parts >= RESTORE_STEP_PARTS) return false;
    const lines = await partLines(bucket, part);
    await loadLines(target.db, saved, triggers, lines);
    advanced(next, lines.length);
    budget -= lines.reduce((sum, line) => sum + line.length + 1, 0);
    parts += 1;
  }
  await open(target, section);
  return true;
}

const resume = (backup: string, now: number): D1RestoreState => ({
  backup,
  phase: 'running',
  started_at: now,
  finished_at: null,
  next: { table: 0, part: 0 },
  rows: 0,
  next_at: now,
  errors: 0,
  error_code: '',
});

/** A step that failed: soon again, or an hour later after the third in a row. */
function stepFailed(state: D1RestoreState, error: unknown, now: number): D1RestoreState {
  const code = error instanceof Error && 'code' in error ? String(error.code) : 'database_error';
  const errors = state.errors + 1;
  const failed = errors >= RESTORE_MAX_ERRORS;
  console.log(JSON.stringify({ restore: { error: code, errors, ...(failed && { failed: state.backup }) } }));
  return failed
    ? { ...state, phase: 'failed', finished_at: now, next_at: now + D1_RESTORE_AGAIN_MS, errors: 0, error_code: code }
    : { ...state, next_at: now + RESTORE_RETRY_MS, errors, error_code: code };
}

export function d1Restore(bound: D1Database, backup: D1BackupConfig, config: D1RestoreConfig = {}): D1Restore {
  const db = backupDatabase(bound);
  const target: Target = { db, backup, config };
  return {
    look: () => lookInto(db, config.seeds ?? {}),
    resume,

    async start(bucket, now) {
      const prefix = await backupPrefix(bucket, '');
      if (typeof prefix !== 'string')
        return !prefix.ok && prefix.code === 'backup_not_found' ? 'backup_not_found' : 'backup_unreadable';
      const section = await readSection(target, bucket, prefix);
      if (typeof section === 'string') return section;
      const rows = section.tables.reduce((sum, table) => sum + table.rows, 0);
      if (rows === 0) return 'backup_empty';
      if (!(await fits(db, section))) return 'backup_unsupported';
      // A database once closed waits for this backup, so all of it has to be there.
      const there = await keysUnder(bucket, prefix);
      if (section.tables.some(({ parts }) => parts.some(({ key }) => !there.has(key)))) return 'part_missing';
      await close(target, prefix, section);
      console.log(JSON.stringify({ restore: { started: prefix, rows } }));
      return resume(prefix, now);
    },

    async step(before, bucket, now) {
      let state: D1RestoreState = { ...before, phase: 'running' };
      try {
        const done = await load(target, bucket, state, (next, rows) => {
          state = { ...state, next, rows: state.rows + rows, errors: 0, error_code: '' };
        });
        if (!done) return { ...state, next_at: now + RESTORE_CONTINUE_MS };
        console.log(JSON.stringify({ restore: { done: state.backup, rows: state.rows } }));
        return { ...state, phase: 'done', finished_at: now };
      } catch (error) {
        return stepFailed(state, error, now);
      }
    },
  };
}

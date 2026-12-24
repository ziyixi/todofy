/**
 * Everything an account holds: each row of each Durable Object and D1 database and each R2 object. The drill compares
 * what came back with what was there, and not with what a backup says it held.
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Rows as text by `<store> <table>`: `DB links`, `MoneyState transactions`, `BACKUPS` (a bucket's own list). */
export type Tables = Map<string, string[]>;

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** The platform's own tables; a Durable Object's key-value storage is one of them and is read key by key. */
export const PLATFORM = /^(?:_cf_|sqlite_|d1_)/u;
/** Where the backup's own jobs and scratch restore drills are, which a new account starts afresh. */
const JOBS =
  /^(?:drill_t\d+|kv:(?:archive|backup|backup_verify|drill|restore|restore_checked|restore_drill|second_copy|second_copy_pull|job:.*))$/u;
/** The backups themselves, in a bucket that may hold more. */
export const BACKUP_FILES = /^(?:backups\/|latest\.json$)/u;

function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return { sha256: sha256(value) };
  return typeof value === 'bigint' ? value.toString() : value;
}
export const rowText = (row: Readonly<Record<string, unknown>>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(row).map(([column, value]) => [column, plain(value)])));

/** One object's rows by table, each key of its key-value storage as a table of its own. */
function* rowsOf(database: DatabaseSync): Generator<readonly [table: string, row: string]> {
  const names = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  for (const name of names.map((row) => String(row['name']))) {
    const statement = database.prepare(`SELECT * FROM "${name}"`);
    statement.setReadBigInts(true);
    if (name === '_cf_KV')
      for (const { key, value } of statement.iterate()) yield [`kv:${String(key)}`, sha256(value as Uint8Array)];
    else if (!PLATFORM.test(name)) for (const row of statement.iterate()) yield [name, rowText(row)];
  }
}

/** Adds the rows of a SQLite file to `tables`, each table under the name `named` gives it, or left out. */
export function readDatabase(path: string, named: (table: string) => string | undefined, tables: Tables): void {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    for (const [table, row] of rowsOf(database)) {
      const name = named(table);
      if (name === undefined) continue;
      const rows = tables.get(name) ?? [];
      rows.push(row);
      tables.set(name, rows);
    }
  } finally {
    database.close();
  }
}

/** The rows of a Worker's Durable Objects, read from the stopped account's folder. */
export async function objectTables(folder: string, worker: string): Promise<Tables> {
  const tables: Tables = new Map();
  const root = join(folder, 'do');
  const classes = (await readdir(root).catch(() => [])).filter((name) => name.startsWith(`${worker}-`));
  for (const directory of classes)
    for (const file of await readdir(join(root, directory)))
      if (file.endsWith('.sqlite') && file !== 'metadata.sqlite')
        readDatabase(
          join(root, directory, file),
          (table) => (JOBS.test(table) ? undefined : `${directory.slice(worker.length + 1)} ${table}`),
          tables,
        );
  return tables;
}

/** By table: how many of its rows are gone, of how many, and one of them. */
export type Lost = Map<string, { readonly rows: number; readonly of: number; readonly sample: string }>;

/**
 * Why rows of a table do not come back. A text excuses the whole table. `rows` says of which rows some may be missing,
 * and none has to be. `columns` excuses only what they hold: every other row must be there with everything else.
 * `came` is what each row on the new account must show, where the new value of such a column matters.
 */
export type Excuse =
  | string
  | {
      readonly why: string;
      readonly columns?: readonly string[];
      readonly rows?: (row: Row) => boolean;
      readonly came?: (row: Row) => boolean;
    };
type Row = Readonly<Record<string, unknown>>;

/** What is still missing of a table, or came wrong, once its excuse is taken into account. */
export function unexcused(table: string, excuse: Excuse, before: Tables, after: Tables): Lost {
  if (typeof excuse === 'string') return new Map();
  const { columns = [], rows: mayGo = () => false, came = () => true } = excuse;
  const wrong = (after.get(table) ?? []).filter((row) => !came(JSON.parse(row) as Row));
  if (wrong.length > 0) return new Map([[table, counted(wrong, after.get(table))]]);
  const kept = (tables: Tables): Tables => {
    const rows = (tables.get(table) ?? [])
      .map((row) => JSON.parse(row) as Row)
      .filter((row) => !mayGo(row))
      .map((row) => rowText(Object.fromEntries(Object.entries(row).filter(([column]) => !columns.includes(column)))));
    return new Map([[table, rows]]);
  };
  return missing(kept(before), kept(after));
}

const counted = (some: readonly string[], all: readonly string[] = []) => ({
  rows: some.length,
  of: all.length,
  sample: (some[0] ?? '').slice(0, 300),
});

/** The rows of `before` that `after` lacks. */
export function missing(before: Tables, after: Tables): Lost {
  const lost: Lost = new Map();
  for (const [table, rows] of before) {
    const left = new Map<string, number>();
    for (const row of after.get(table) ?? []) left.set(row, (left.get(row) ?? 0) + 1);
    const gone = rows.filter((row) => {
      const count = left.get(row) ?? 0;
      left.set(row, count - 1);
      return count <= 0;
    });
    if (gone.length > 0) lost.set(table, counted(gone, rows));
  }
  return lost;
}

#!/usr/bin/env node
/**
 * Restore a daily backup of the links app (worker/src/backup-runner.ts; docs/backup.md) into a new, empty D1.
 *
 *   download  fetch a backup's manifest and parts from R2 with `wrangler r2 object get` into a private directory
 *           outside the repository, and check every part (SHA-256, rows, columns). By default the newest backup of
 *           `links-backups` (its latest.json); `--backup backups/<job start>` names one.
 *   config  write the restore target's wrangler config: its DB binding, the committed account and the absolute
 *           links/migrations. It refuses the production database's id or name, a path inside the repository and an
 *           existing file. It has no Worker, so nothing can be deployed with it.
 *   sql     check every part against the manifest again and write one SQL file of INSERTs, one per row, that a
 *           re-run leaves alone; it refuses a statement over D1's limit and leaves out a revision newer than its
 *           link (an edit during the backup, restoredRows).
 *   verify  check that the restored database has the backup's migration applied and holds exactly the backup's rows:
 *           every table read back in key order, page by page, and compared row for row, value for value.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote
 *   node tools/backup-restore.ts config --database-name links-restore --database-id <uuid> --out <outside>/restore.toml
 *   node tools/backup-restore.ts sql --in <outside>/restore --out <outside>/links-restore.sql
 *   node tools/backup-restore.ts verify --in <outside>/restore --config <outside>/restore.toml --remote
 *
 * A download directory holds manifest.json and parts/<key>. `--local --persist-to <dir>` in place of `--remote` works
 * on a local copy. Files are written owner-only and row contents are never printed. Node only, no dependencies;
 * the steps every app's tool takes alike (wrangler, owner-only files, part checks) are tools/backup-restore's.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bucketOf,
  bucketThrough,
  chosenBackup,
  d1Query,
  familyRows,
  fetchParts,
  MAX_STATEMENT_BYTES,
  privateDirectory,
  privateText,
  readManifestFile,
  required,
  RestoreError,
  restoreConfig as kitRestoreConfig,
  runTool,
  sqlLiteral,
} from '../../tools/backup-restore/restore-kit.mts';

export { MAX_STATEMENT_BYTES, RestoreError };

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FORMAT = 'links-backup-v1';
const BUCKET = 'links-backups';
const NAME = /^[a-z_][a-z0-9_]*$/;
/** The tables of migrations/, in restore order (no references between them, no triggers). */
export const RESTORE_ORDER = ['links', 'link_revisions', 'request_log'];
/** Rows `verify` reads back per `wrangler d1 execute`. */
export const VERIFY_ROWS = 500;

interface Part {
  key: string;
  rows: number;
  sha256: string;
}
interface Table {
  name: string;
  columns: string[];
  key: string[];
  rows: number;
  parts: Part[];
}
interface Mark {
  update_time: number;
  rows: Record<string, number>;
}
interface LinksSection {
  schema_version: string;
  change_mark: { start: Mark; end: Mark };
  tables: Table[];
}
type Value = string | number | null;
export interface Backup {
  section: LinksSection;
  /** Each table's rows in key order, as arrays in its columns' order. */
  rows: Map<string, Value[][]>;
}

/** The manifest's links section with every part checked (SHA-256, width and row counts), as rows by table. */
export function readBackup(root: string): Backup {
  const manifest = readManifestFile(root) as { format?: unknown; links?: LinksSection };
  if (manifest.format !== FORMAT) throw new RestoreError(`manifest.json: format is not ${FORMAT}`);
  const section = manifest.links;
  if (!section || !Array.isArray(section.tables)) throw new RestoreError('manifest.json has no links section');
  const names = section.tables.map((table) => table.name);
  if (names.join() !== RESTORE_ORDER.join()) throw new RestoreError(`unexpected tables: ${names.join(', ')}`);
  const rows = new Map<string, Value[][]>();
  for (const table of section.tables) {
    if (![...table.columns, ...table.key].every((column) => NAME.test(column)) || !table.key.length)
      throw new RestoreError(`${table.name}: invalid column name`);
    if (!table.key.every((column) => table.columns.includes(column)))
      throw new RestoreError(`${table.name}: the key is not among the columns`);
    const values = familyRows(
      root,
      { ...table, width: table.columns.length },
      {
        value: (value) => value === null || typeof value === 'string' || Number.isFinite(value),
      },
    ) as Value[][];
    rows.set(table.name, values);
  }
  return { section, rows };
}

/**
 * The rows a restore loads: the backup's, less the revisions its links rows do not reach. Owner edits continue while
 * a job runs and the links table is read before link_revisions, so a link edited or created after its row was read
 * can have a revision newer than that row, or no row at all. Loaded as they are, the next edit or create of that key
 * would collide with them (a revision's key and number are its primary key). A consistent backup loses nothing.
 */
export function restoredRows({ section, rows }: Backup): { rows: Map<string, Value[][]>; dropped: number } {
  const column = (table: string, name: string) => {
    const index = section.tables.find((candidate) => candidate.name === table)?.columns.indexOf(name) ?? -1;
    if (index < 0) throw new RestoreError(`${table}: no ${name} column`);
    return index;
  };
  const [key, revision] = [column('links', 'key'), column('links', 'revision')];
  const current = new Map((rows.get('links') ?? []).map((row) => [row[key], row[revision]]));
  const [revisionKey, number] = [column('link_revisions', 'key'), column('link_revisions', 'revision')];
  const revisions = rows.get('link_revisions') ?? [];
  const kept = revisions.filter((row) => {
    const [at, made] = [current.get(row[revisionKey]), row[number]];
    return typeof at === 'number' && typeof made === 'number' && made <= at;
  });
  return { rows: new Map([...rows, ['link_revisions', kept]]), dropped: revisions.length - kept.length };
}

/** The restore SQL: every row restoredRows keeps once, as an INSERT that a re-run leaves alone. */
export function restoreSql(backup: Backup): { sql: string; statements: number; dropped: number } {
  const { section } = backup;
  const { rows, dropped } = restoredRows(backup);
  const lines = [
    `-- links restore of schema ${section.schema_version}. Load it into a new D1 with that migration (or a later,` +
      ' additive one) applied and no rows.',
  ];
  for (const table of section.tables) {
    const insert = `INSERT INTO ${table.name}(${table.columns.join(',')}) VALUES`;
    for (const row of rows.get(table.name) ?? []) {
      const statement = `${insert}(${row.map(sqlLiteral).join(',')}) ON CONFLICT DO NOTHING;`;
      if (Buffer.byteLength(statement) > MAX_STATEMENT_BYTES)
        throw new RestoreError(`${table.name}: a row exceeds D1's statement limit`);
      lines.push(statement);
    }
  }
  return { sql: `${lines.join('\n')}\n`, statements: lines.length - 1, dropped };
}

/** The restore target's config: only the new database's DB binding and this checkout's migrations. */
export function restoreConfig(name: string, id: string): string {
  return kitRestoreConfig(APP, name, id);
}

/**
 * The restored database against the backup: the migration applied, then every table read back in key order,
 * VERIFY_ROWS at a time, each row compared value for value with the backup's row at the same place.
 */
export function verifyRestore(
  backup: Backup,
  read: (sql: string) => Record<string, unknown>[],
): { ok: boolean; lines: string[] } {
  const { section } = backup;
  const { rows } = restoredRows(backup);
  const applied = JSON.parse(
    String(read('SELECT json_group_array(name) AS m FROM d1_migrations')[0]?.m ?? '[]'),
  ) as string[];
  let ok = applied.includes(section.schema_version);
  const lines = [`${ok ? 'PASS' : 'FAIL'} schema_version ${section.schema_version}${ok ? '' : ' (not applied)'}`];
  for (const table of section.tables) {
    const expected = rows.get(table.name) ?? [];
    const key = table.key.join(',');
    let found = 0;
    let differing = 0;
    let after: unknown[] | null = null;
    for (;;) {
      const where: string = after === null ? '' : `WHERE (${key})>(${after.map(sqlLiteral).join(',')})`;
      const page = read(
        `SELECT json_array(${table.columns.join(',')}) AS r,json_array(${key}) AS k FROM ${table.name} ${where} ORDER BY ${key} LIMIT ${String(VERIFY_ROWS)}`,
      );
      for (const row of page) {
        const restored = JSON.stringify(JSON.parse(String(row.r)));
        if (restored !== JSON.stringify(expected[found])) differing += 1;
        found += 1;
      }
      if (page.length < VERIFY_ROWS) break;
      after = JSON.parse(String(page.at(-1)?.k)) as unknown[];
    }
    const matches = found === expected.length && differing === 0;
    ok &&= matches;
    lines.push(
      `${matches ? 'PASS' : 'FAIL'} ${table.name} rows=${String(found)}/${String(expected.length)}` +
        (differing ? ` differing=${String(differing)}` : ''),
    );
  }
  return { ok, lines };
}

/**
 * The backup's manifest and parts from R2 into `root` (manifest.json and parts/<key>), each object owner-only: the
 * newest one (latest.json) unless `--backup` names a prefix. Every part is then checked against the manifest.
 */
function download(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  const backup = chosenBackup(args, root, bucket, undefined, 'backups/2026-10-28T052500Z/');
  bucket.get(`${backup}manifest.json`, resolve(root, 'manifest.json'));
  const manifest = readManifestFile(root) as { links?: LinksSection };
  const keys = (manifest.links?.tables ?? []).flatMap((table) => table.parts.map((part) => part.key));
  fetchParts(bucket, root, backup, keys);
  const { section } = readBackup(root);
  return [
    `backup ${backup}`,
    ...section.tables.map(
      (table) => `PASS ${table.name} rows=${String(table.rows)} parts=${String(table.parts.length)}`,
    ),
  ];
}

runTool(import.meta.url, {
  download: (args) => download(privateDirectory(APP, required(args, 'download', '--out')), args),
  config: async (args) => {
    const out = required(args, 'config', '--out');
    const [name, id] = [required(args, 'config', '--database-name'), required(args, 'config', '--database-id')];
    await privateText(APP, out, restoreConfig(name, id));
    return [`wrote ${out}`];
  },
  sql: async (args) => {
    const backup = readBackup(required(args, 'sql', '--in'));
    const { sql, statements, dropped } = restoreSql(backup);
    await privateText(APP, required(args, 'sql', '--out'), sql);
    const lines = backup.section.tables.map((table) => `PASS ${table.name} rows=${String(table.rows)}`);
    lines.push(`statements=${String(statements)}`);
    if (dropped)
      lines.unshift(`WARN ${String(dropped)} revisions newer than their link (edits during the backup) are left out`);
    const { start, end } = backup.section.change_mark;
    if (JSON.stringify(start) !== JSON.stringify(end))
      lines.unshift('WARN the links changed while the backup ran: rows may mix both states');
    return lines;
  },
  verify: (args) => verifyRestore(readBackup(required(args, 'verify', '--in')), (sql) => d1Query(APP, args, sql)),
});

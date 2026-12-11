#!/usr/bin/env node
/**
 * Mailsort's daily backups (worker/src/backup.ts; docs/backup.md) on the owner's machine. The restore itself runs inside
 * MailsortState (BackupService's RestoreBackup, worker/src/restore.ts), which reads the backup from its own bucket; this
 * tool fetches, checks and keeps a copy, and puts one back into a bucket that lacks it.
 *
 *   download  fetch a backup's manifest and parts with `wrangler r2 object get` into a private directory outside the
 *             repository, and check every part: the newest (latest.json) unless `--backup backups/<job start>/`.
 *   verify    check a download again: every part's SHA-256, row count and width against the manifest.
 *   sqlite    load a download into a new SQLite file with the backup's own schema and compare every table's rows with
 *             the manifest: the data readable without Cloudflare, and the restore's load checked offline.
 *   upload    put a download into a bucket (`--bucket`) with `wrangler r2 object put`: the parts, then the manifest, so a
 *             partial upload is never a complete backup; it refuses a prefix whose manifest is already there.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote
 *   node tools/backup-restore.ts verify --in <outside>/restore
 *   node tools/backup-restore.ts sqlite --in <outside>/restore --out <outside>/mailsort.sqlite
 *   node tools/backup-restore.ts upload --in <outside>/restore --bucket mailsort-backups --remote
 *
 * A download directory holds manifest.json and parts/<key>. `--local --persist-to <dir>` in place of `--remote` works on
 * a local bucket. Files are written owner-only and row contents are never printed. Node only, no dependencies;
 * the steps every app's tool takes alike (wrangler, owner-only files, part checks) are tools/backup-restore's.
 */
import { chmodSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  BACKUP_PREFIX,
  bucketOf,
  bucketThrough,
  chosenBackup,
  familyRows,
  fetchParts,
  privateDirectory,
  readManifestFile,
  required,
  RestoreError,
  runTool,
} from '../../tools/backup-restore/restore-kit.mts';

export { RestoreError };

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FORMAT = 'mailsort-backup-v1';
const BUCKET = 'mailsort-backups';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface Part {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}
export interface Table {
  name: string;
  sql: string;
  indexes: string[];
  columns: string[];
  key: string[];
  rows: number;
  parts: Part[];
}
export interface Manifest {
  format: string;
  object: string;
  started_at: string;
  created_at: string;
  schema_version: number;
  tables: Table[];
}
export type Value = string | number | null | Uint8Array;

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The manifest's structure, checked as the restore in the object checks it. */
export function checkManifest(manifest: Manifest, prefix: string): Manifest {
  if (manifest.format !== FORMAT) throw new RestoreError(`manifest.json: format is not ${FORMAT}`);
  if (!count(manifest.schema_version) || !Array.isArray(manifest.tables))
    throw new RestoreError('manifest.json: no schema version or tables');
  const names = new Set<string>();
  for (const table of manifest.tables) {
    if (!IDENTIFIER.test(table.name) || names.has(table.name))
      throw new RestoreError('manifest.json: an invalid or repeated table name');
    names.add(table.name);
    const statements = [table.sql, ...table.indexes];
    if (
      !new RegExp(`^CREATE TABLE "?${table.name}"?\\s*\\(`).test(table.sql) ||
      statements.some((sql) => typeof sql !== 'string' || sql.includes(';')) ||
      !table.indexes.every((sql) => new RegExp(`^CREATE (UNIQUE )?INDEX [^;]* ON "?${table.name}"?\\s*\\(`).test(sql))
    ) {
      throw new RestoreError(`${table.name}: an unexpected schema statement`);
    }
    if (!table.columns.length || !table.columns.every((column) => IDENTIFIER.test(column)))
      throw new RestoreError(`${table.name}: invalid column name`);
    for (const part of table.parts) {
      if (!part.key.startsWith(`${prefix}${table.name}/`) || part.key.split('/').includes('..'))
        throw new RestoreError('a part key leaves the backup');
      if (!/^[0-9a-f]{64}$/.test(part.sha256) || !count(part.rows))
        throw new RestoreError(`${part.key}: invalid part entry`);
    }
    if (!count(table.rows) || table.parts.reduce((sum, part) => sum + part.rows, 0) !== table.rows)
      throw new RestoreError(`${table.name}: parts and rows disagree`);
  }
  if (!names.has('meta')) throw new RestoreError('manifest.json: no meta table');
  return manifest;
}

/** One stored JSON value back as SQLite's (worker/src/backup.ts encodeValue). */
function decodeValue(value: unknown, where: string): Value {
  if (value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
    return value;
  if (typeof value === 'object' && 'blob' in value && typeof value.blob === 'string')
    return new Uint8Array(Buffer.from(value.blob, 'base64'));
  if (typeof value === 'object' && 'real' in value && (value.real === 'Infinity' || value.real === '-Infinity'))
    return Number(value.real);
  throw new RestoreError(`${where}: an unreadable value`);
}

/** A download's manifest and every table's rows, each part checked against its SHA-256, row count and width. */
export function readBackup(root: string): { manifest: Manifest; prefix: string; rows: Map<string, Value[][]> } {
  const manifest = readManifestFile(root) as Manifest;
  const prefix = /^(backups\/[^/]+\/)/.exec(manifest.tables?.flatMap((table) => table.parts)[0]?.key ?? '')?.[1] ?? '';
  if (!BACKUP_PREFIX.test(prefix)) throw new RestoreError('manifest.json: its parts name no backup prefix');
  checkManifest(manifest, prefix);
  const rows = new Map<string, Value[][]>();
  for (const table of manifest.tables) {
    const values = familyRows(root, { ...table, width: table.columns.length }, { within: prefix });
    rows.set(
      table.name,
      values.map((row) => row.map((value) => decodeValue(value, table.name))),
    );
  }
  return { manifest, prefix, rows };
}

const quote = (name: string) => (name === 'rowid' ? name : `"${name}"`);

/** A new SQLite file with the backup's schema and rows; every table's count against the manifest. */
export function loadSqlite(root: string, out: string): { ok: boolean; lines: string[] } {
  const { manifest, rows } = readBackup(root);
  if (existsSync(out)) throw new RestoreError('the output exists; nothing was written');
  const db = new DatabaseSync(out);
  chmodSync(out, 0o600);
  try {
    db.exec('BEGIN');
    for (const table of manifest.tables) db.exec(table.sql);
    for (const table of manifest.tables) for (const index of table.indexes) db.exec(index);
    for (const table of manifest.tables) {
      const insert = db.prepare(
        `INSERT INTO ${quote(table.name)} (${table.columns.map(quote).join(', ')}) VALUES (${table.columns.map(() => '?').join(', ')})`,
      );
      for (const row of rows.get(table.name) ?? []) insert.run(...(row as SQLInputValue[]));
    }
    db.exec('COMMIT');
    let ok = true;
    const lines = [`backup schema_version=${String(manifest.schema_version)} started_at=${manifest.started_at}`];
    for (const table of manifest.tables) {
      const found = (db.prepare(`SELECT count(*) AS n FROM ${quote(table.name)}`).get() as { n: number }).n;
      ok &&= found === table.rows;
      lines.push(`${found === table.rows ? 'PASS' : 'FAIL'} ${table.name} rows=${String(found)}/${String(table.rows)}`);
    }
    return { ok, lines };
  } finally {
    db.close();
  }
}

/** The backup's manifest and parts from R2 into `root`, each object owner-only, then every part checked. */
function download(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  const backup = chosenBackup(args, root, bucket, BACKUP_PREFIX, 'backups/2026-10-28T114100Z/');
  bucket.get(`${backup}manifest.json`, resolve(root, 'manifest.json'));
  const manifest = checkManifest(readManifestFile(root) as Manifest, backup);
  fetchParts(
    bucket,
    root,
    backup,
    manifest.tables.flatMap((table) => table.parts.map((part) => part.key)),
  );
  return [`backup ${backup}`, ...verify(root)];
}

function verify(root: string): string[] {
  const { manifest } = readBackup(root);
  return manifest.tables.map(
    (table) => `PASS ${table.name} rows=${String(table.rows)} parts=${String(table.parts.length)}`,
  );
}

/** Every part, then the manifest, into `--bucket`; a prefix that already holds a manifest is refused. */
function upload(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  const { manifest, prefix } = readBackup(root);
  if (bucket.has(`${prefix}manifest.json`, resolve(root, '.existing-manifest.json')))
    throw new RestoreError(`${bucket.name} already holds ${prefix}manifest.json; nothing was uploaded`);
  for (const table of manifest.tables)
    for (const part of table.parts) bucket.put(part.key, resolve(root, 'parts', part.key), 'application/gzip');
  bucket.put(`${prefix}manifest.json`, resolve(root, 'manifest.json'), 'application/json');
  return [
    `uploaded ${prefix} to ${bucket.name}`,
    ...manifest.tables.map((table) => `PASS ${table.name} parts=${String(table.parts.length)}`),
  ];
}

runTool(import.meta.url, {
  download: (args) => download(privateDirectory(APP, required(args, 'download', '--out')), args),
  verify: (args) => verify(required(args, 'verify', '--in')),
  sqlite: (args) => loadSqlite(required(args, 'sqlite', '--in'), resolve(required(args, 'sqlite', '--out'))),
  upload: (args) => upload(required(args, 'upload', '--in'), args),
});

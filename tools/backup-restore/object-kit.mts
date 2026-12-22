/**
 * The owner-run tool of an app whose store is a Durable Object backed up by @ziyixi/backup-kit: copies of its backups.
 * The restore itself runs inside the object, from the app's own bucket; an app's `tools/backup-restore.ts` is one call
 * of `objectTool` with its manifest's format and its bucket.
 *
 *   download  fetch a backup's manifest and parts with `wrangler r2 object get` into a private directory outside the
 *             repository, and check every part against the manifest: the newest backup (latest.json) unless
 *             `--backup backups/<job start>/` names one.
 *   verify    check a download again, offline: every part's SHA-256, gzip, row count and row width; prints the rows of
 *             each table and of the KV keys.
 *   sqlite    load a download into a new SQLite file with the backup's own tables (and the KV keys as a table `kv` of
 *             JSON values): the data readable without Cloudflare.
 *   upload    put a checked download into a bucket with `wrangler r2 object put`, the parts first and the manifest last,
 *             so a bucket that lost it (or a new account's) holds a backup the restore can read. It refuses a bucket
 *             that already holds that backup's manifest: a complete backup is never rewritten.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote [--backup backups/<job start>/]
 *   node tools/backup-restore.ts verify --in <outside>/restore
 *   node tools/backup-restore.ts sqlite --in <outside>/restore --out <outside>/store.sqlite
 *   node tools/backup-restore.ts upload --in <outside>/restore --remote [--bucket <name>]
 *
 * A backup of an app that keeps files beside its rows (the kit's `files`: page texts, pictures) names them in its
 * manifest's `evidence`; download, verify and upload then take each file too, checked by its size and SHA-256.
 *
 * A download directory holds manifest.json, parts/<key> and evidence/<file key>. `--local --persist-to <dir>` in place of `--remote` works
 * on a local copy; `--bucket` names another bucket. Files are written owner-only and row contents are never printed.
 */
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  appDirectory,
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
  safeKey,
  sha256,
  type Family,
  type Outcome,
} from './restore-kit.mts';

/** What an app's tool says of its backups. */
export interface ObjectTool {
  /** The manifest's `format`, as the app's sqlBackup writes it. */
  readonly format: string;
  /** The app's backup bucket. */
  readonly bucket: string;
}
interface StoredTable extends Family {
  /** The table's CREATE statement and its columns, by rowid `rowid` first. */
  readonly sql: string;
  readonly columns: readonly string[];
}
/** A file the rows name, as the manifest lists its copy (`evidence/<key>` in the bucket and in a download). */
interface StoredFile {
  readonly key: string;
  readonly sha256: string;
  readonly bytes: number;
}
export interface ObjectBackup {
  readonly prefix: string;
  readonly schema_version: number;
  readonly created_at: string;
  readonly families: readonly StoredTable[];
  /** Undefined for an app without files. */
  readonly evidence?: { readonly objects: readonly StoredFile[]; readonly missing: readonly string[] };
}
interface Manifest {
  format?: unknown;
  started_at?: unknown;
  created_at?: unknown;
  schema_version?: unknown;
  tables?: Omit<StoredTable, 'width'>[];
  kv?: Pick<Family, 'rows' | 'parts'>;
  evidence?: NonNullable<ObjectBackup['evidence']>;
}
const FILES = 'evidence/';
const FILE_TYPES: Readonly<Record<string, string>> = { json: 'application/json', jpg: 'image/jpeg' };
const fileType = (key: string): string => FILE_TYPES[key.split('.').at(-1) ?? ''] ?? 'application/octet-stream';
const KV = { name: 'kv', sql: 'CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)', columns: ['key', 'value'] };

/** The manifest in `root` as the job wrote it: its prefix is the job's start, to the second. */
function readManifest(root: string, format: string): ObjectBackup {
  const manifest = readManifestFile(root) as Manifest;
  if (manifest.format !== format || !Array.isArray(manifest.tables))
    throw new RestoreError(`manifest.json: format is not ${format}`);
  const prefix = `backups/${String(manifest.started_at).replaceAll(':', '')}/`;
  if (!BACKUP_PREFIX.test(prefix)) throw new RestoreError('manifest.json: started_at is not a job start');
  const { evidence } = manifest;
  if (evidence && !evidence.objects.every((file) => safeKey(file.key)))
    throw new RestoreError('a file key leaves the download directory');
  return {
    prefix,
    schema_version: Number(manifest.schema_version),
    created_at: String(manifest.created_at),
    families: [...manifest.tables, ...(manifest.kv ? [{ ...KV, ...manifest.kv }] : [])].map((table) => ({
      ...table,
      width: table.columns.length,
    })),
    ...(evidence ? { evidence } : {}),
  };
}

function checkFile(root: string, file: StoredFile): void {
  let data: Buffer;
  try {
    data = readFileSync(resolve(root, FILES, file.key));
  } catch {
    throw new RestoreError(`${FILES}${file.key}: missing`);
  }
  if (data.byteLength !== file.bytes || sha256(data) !== file.sha256)
    throw new RestoreError(`${FILES}${file.key}: SHA-256 or size differs from the manifest`);
}

/** A download's manifest with every part (SHA-256, gzip, row count and width) and every file checked. */
export function readObjectBackup(root: string, format: string): ObjectBackup {
  const backup = readManifest(root, format);
  for (const family of backup.families) familyRows(root, family, { within: backup.prefix });
  for (const file of backup.evidence?.objects ?? []) checkFile(root, file);
  return backup;
}

const lines = ({ families, evidence }: ObjectBackup, withParts: boolean): string[] => [
  ...families.map(
    ({ name, rows, parts }) => `PASS ${name} rows=${String(rows)}${withParts ? ` parts=${String(parts.length)}` : ''}`,
  ),
  ...(evidence
    ? [`PASS evidence files=${String(evidence.objects.length)} missing_in_backup=${String(evidence.missing.length)}`]
    : []),
];

/** The backup's manifest, parts and files into `root`, each object owner-only, then checked. */
function download(app: string, tool: ObjectTool, root: string, args: string[]): string[] {
  const bucket = bucketThrough(app, args, bucketOf(args, tool.bucket));
  const prefix = chosenBackup(args, root, bucket);
  bucket.get(`${prefix}manifest.json`, resolve(root, 'manifest.json'));
  const backup = readManifest(root, tool.format);
  if (backup.prefix !== prefix) throw new RestoreError('the manifest names another backup');
  fetchParts(
    bucket,
    root,
    prefix,
    backup.families.flatMap((family) => family.parts.map((part) => part.key)),
  );
  for (const { key } of backup.evidence?.objects ?? []) bucket.get(FILES + key, resolve(root, FILES, key));
  return [`backup ${prefix}`, ...lines(readObjectBackup(root, tool.format), true)];
}

/** A stored JSON value as SQLite's: a blob is {"blob": base64}; a KV value stays JSON. */
function sqlValue(value: unknown, table: string): SQLInputValue {
  if (table === KV.name && typeof value !== 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'number') return value;
  if (typeof value === 'string') return value;
  const { blob } = value as { blob?: unknown };
  if (typeof blob === 'string') return Buffer.from(blob, 'base64');
  throw new RestoreError(`${table}: an unreadable value`);
}

/** A new owner-only SQLite file with the backup's tables and rows; every table's count against the manifest. */
function loadSqlite(tool: ObjectTool, root: string, out: string): Outcome {
  const backup = readObjectBackup(root, tool.format);
  if (existsSync(out)) throw new RestoreError('the output exists; nothing was written');
  const db = new DatabaseSync(out);
  chmodSync(out, 0o600);
  try {
    db.exec('BEGIN');
    const counts = backup.families.map((table) => {
      // prepare() takes one statement, whatever the manifest holds.
      db.prepare(table.sql).run();
      const columns = table.columns.map((column) => (column === 'rowid' ? column : `"${column}"`)).join(', ');
      const insert = db.prepare(
        `INSERT INTO "${table.name}" (${columns}) VALUES (${table.columns.map(() => '?').join(', ')})`,
      );
      for (const row of familyRows(root, table, { within: backup.prefix }))
        insert.run(...row.map((value) => sqlValue(value, table.name)));
      const { n } = db.prepare(`SELECT count(*) AS n FROM "${table.name}"`).get() as { n: number };
      return { ...table, found: n };
    });
    db.exec('COMMIT');
    return {
      ok: counts.every(({ found, rows }) => found === rows),
      lines: counts.map(
        ({ name, found, rows }) => `${found === rows ? 'PASS' : 'FAIL'} ${name} rows=${String(found)}/${String(rows)}`,
      ),
    };
  } finally {
    db.close();
  }
}

/** A checked download into a bucket: the files, every part, then the manifest, which makes it a complete backup there. */
function upload(app: string, tool: ObjectTool, root: string, args: string[]): string[] {
  const backup = readObjectBackup(root, tool.format);
  const bucket = bucketThrough(app, args, bucketOf(args, tool.bucket));
  if (bucket.has(`${backup.prefix}manifest.json`, resolve(root, 'existing-manifest.json')))
    throw new RestoreError(`${bucket.name} already holds ${backup.prefix} complete; it is not rewritten`);
  const files = backup.evidence?.objects ?? [];
  for (const { key } of files) bucket.put(FILES + key, resolve(root, FILES, key), fileType(key));
  const parts = backup.families.flatMap((family) => family.parts);
  for (const part of parts) bucket.put(part.key, resolve(root, 'parts', part.key), 'application/gzip');
  bucket.put(`${backup.prefix}manifest.json`, resolve(root, 'manifest.json'), 'application/json');
  return [
    `backup ${backup.prefix}`,
    ...lines(backup, true),
    `put ${files.length > 0 ? `${String(files.length)} files, ` : ''}${String(parts.length)} parts and the manifest into ${bucket.name}`,
  ];
}

/** The tool's command line, when `url` (the tool's import.meta.url) is the script node started. */
export function objectTool(url: string, tool: ObjectTool): void {
  const app = appDirectory(url);
  runTool(
    url,
    {
      download: (args) => download(app, tool, privateDirectory(app, required(args, 'download', '--out')), args),
      verify: (args) => {
        const backup = readObjectBackup(required(args, 'verify', '--in'), tool.format);
        return [
          `backup ${backup.prefix} schema_version=${String(backup.schema_version)} created_at=${backup.created_at}`,
          ...lines(backup, false),
        ];
      },
      sqlite: (args) => loadSqlite(tool, required(args, 'sqlite', '--in'), resolve(required(args, 'sqlite', '--out'))),
      upload: (args) => upload(app, tool, required(args, 'upload', '--in'), args),
    },
    'restore tool failed',
  );
}

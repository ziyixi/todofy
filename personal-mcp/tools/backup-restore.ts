#!/usr/bin/env node
/**
 * Copies of Personal MCP's daily backups (worker/src/backup.ts; docs/backup.md). The restore itself runs inside the
 * SubscriptionStore object, from its own BACKUPS bucket (`POST /owner/restore`); this tool moves and checks copies.
 *
 *   download  fetch a backup's manifest and parts with `wrangler r2 object get` into a private directory outside the
 *             repository, and check every part against the manifest: the newest backup (latest.json) unless
 *             `--backup backups/<job start>/` names one.
 *   verify    check a download again, offline: every part's SHA-256, gzip, row count and row width; prints the rows of
 *             each table and of the KV keys.
 *   upload    put a checked download into a bucket with `wrangler r2 object put`, the parts first and the manifest last,
 *             so a bucket that lost it (or a new account's) holds a backup the restore can read. It refuses a bucket
 *             that already holds that backup's manifest: a complete backup is never rewritten.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote [--backup backups/<job start>/]
 *   node tools/backup-restore.ts verify --in <outside>/restore
 *   node tools/backup-restore.ts upload --in <outside>/restore --remote [--bucket <name>]
 *
 * A download directory holds manifest.json and parts/<key>. `--local --persist-to <dir>` in place of `--remote` works
 * on a local copy; `--bucket` names another bucket. Files are written owner-only and row contents are never printed
 * (the backup holds Work memory, callback URLs and signing secrets). Node only, no dependencies;
 * the steps every app's tool takes alike (wrangler, owner-only files, part checks) are tools/backup-restore's.
 */
import { dirname, resolve } from 'node:path';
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
  type Family,
} from '../../tools/backup-restore/restore-kit.mts';

export { RestoreError };

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FORMAT = 'personal-mcp-backup-v1';
const BUCKET = 'personal-mcp-backups';

interface Part {
  key: string;
  rows: number;
  sha256: string;
}
export interface Backup {
  prefix: string;
  schema_version: number;
  created_at: string;
  families: Family[];
}
interface Manifest {
  format?: unknown;
  started_at?: unknown;
  created_at?: unknown;
  schema_version?: unknown;
  tables?: { name: string; columns: string[]; rows: number; parts: Part[] }[];
  kv?: { rows: number; parts: Part[] };
}

function readManifest(root: string): Manifest {
  return readManifestFile(root) as Manifest;
}

/** The prefix a job writes under: its start, to the second (backup.ts). */
function prefixOf(manifest: Manifest): string {
  const prefix = `backups/${String(manifest.started_at).replaceAll(':', '')}/`;
  if (!BACKUP_PREFIX.test(prefix)) throw new RestoreError('manifest.json: started_at is not a job start');
  return prefix;
}

function familiesOf(manifest: Manifest): Family[] {
  if (manifest.format !== FORMAT || !Array.isArray(manifest.tables) || !manifest.kv)
    throw new RestoreError(`manifest.json: format is not ${FORMAT}`);
  return [
    ...manifest.tables.map((table) => ({
      name: table.name,
      width: table.columns.length,
      rows: table.rows,
      parts: table.parts,
    })),
    { name: 'kv', width: 2, rows: manifest.kv.rows, parts: manifest.kv.parts },
  ];
}

/** The manifest with every part checked (SHA-256, gzip, row count and width), as the job wrote it. */
export function readBackup(root: string): Backup {
  const manifest = readManifest(root);
  const families = familiesOf(manifest);
  const prefix = prefixOf(manifest);
  for (const family of families) familyRows(root, family, { within: prefix });
  return { prefix, schema_version: Number(manifest.schema_version), created_at: String(manifest.created_at), families };
}

function lines(backup: Backup, withParts: boolean): string[] {
  return backup.families.map(
    (family) =>
      `PASS ${family.name} rows=${String(family.rows)}${withParts ? ` parts=${String(family.parts.length)}` : ''}`,
  );
}

/** The backup's manifest and parts into `root` (manifest.json and parts/<key>), each object owner-only, then checked. */
function download(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  const backup = chosenBackup(args, root, bucket);
  bucket.get(`${backup}manifest.json`, resolve(root, 'manifest.json'));
  fetchParts(
    bucket,
    root,
    backup,
    familiesOf(readManifest(root)).flatMap((family) => family.parts.map((part) => part.key)),
  );
  const checked = readBackup(root);
  if (checked.prefix !== backup) throw new RestoreError('the manifest names another backup');
  return [`backup ${backup}`, ...lines(checked, true)];
}

/** A checked download into a bucket: every part, then the manifest, which makes it a complete backup there. */
function upload(root: string, args: string[]): string[] {
  const backup = readBackup(root);
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  if (bucket.has(`${backup.prefix}manifest.json`, resolve(root, 'existing-manifest.json')))
    throw new RestoreError(`${bucket.name} already holds ${backup.prefix} complete; it is not rewritten`);
  let parts = 0;
  for (const family of backup.families)
    for (const part of family.parts) {
      bucket.put(part.key, resolve(root, 'parts', part.key), 'application/gzip');
      parts += 1;
    }
  bucket.put(`${backup.prefix}manifest.json`, resolve(root, 'manifest.json'), 'application/json');
  return [
    `backup ${backup.prefix}`,
    ...lines(backup, true),
    `put ${String(parts)} parts and the manifest into ${bucket.name}`,
  ];
}

runTool(
  import.meta.url,
  {
    download: (args) => download(privateDirectory(APP, required(args, 'download', '--out')), args),
    verify: (args) => {
      const backup = readBackup(required(args, 'verify', '--in'));
      return [
        `backup ${backup.prefix} schema_version=${String(backup.schema_version)} created_at=${backup.created_at}`,
        ...lines(backup, false),
      ];
    },
    upload: (args) => upload(required(args, 'upload', '--in'), args),
  },
  'restore tool failed',
);

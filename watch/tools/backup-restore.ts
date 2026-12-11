#!/usr/bin/env node
/**
 * Watch's daily backups (worker/src/backup.ts; docs/backup.md) on the owner's machine.
 *
 *   download  fetch a backup's manifest, its parts and the evidence copies it names from R2 with `wrangler r2 object
 *             get` into a private directory outside the repository, and check each against the manifest's SHA-256.
 *             By default the newest backup of `watch-backups` (its latest.json); `--backup backups/<job start>/` names
 *             one.
 *   verify    check a download again: every part's SHA-256, gzip, row count and width, every evidence copy's SHA-256
 *             and size. Prints the rows per table and the evidence count.
 *   upload    put a checked download into a bucket with `wrangler r2 object put`: the evidence copies, the parts, then
 *             the manifest (a prefix without it is incomplete), never latest.json. For a lost `watch-backups` (a new
 *             bucket bound as BACKUPS) or a local rehearsal; the restore itself runs inside WatchState (RestoreBackup)
 *             and names the backup.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote [--backup backups/<job start>/]
 *   node tools/backup-restore.ts verify --in <outside>/restore
 *   node tools/backup-restore.ts upload --in <outside>/restore --bucket <bucket> --remote
 *
 * A download directory holds manifest.json, parts/<part key> and evidence/<evidence key>. `--local --persist-to <dir>`
 * in place of `--remote` works on a local copy; `--bucket` reads another bucket. Files are written owner-only and their
 * contents are never printed. Node only, no dependencies;
 * the steps every app's tool takes alike (wrangler, owner-only files, part checks) are tools/backup-restore's.
 */
import { readFileSync } from 'node:fs';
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
  safeKey,
  sha256,
} from '../../tools/backup-restore/restore-kit.mts';

export { bucketOf, RestoreError };

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FORMAT = 'watch-backup-v1';
export const BUCKET = 'watch-backups';
export const EVIDENCE_ROOT = 'evidence/';

interface Part {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}
interface Table {
  name: string;
  columns: string[];
  rows: number;
  parts: Part[];
}
interface Evidence {
  key: string;
  sha256: string;
  bytes: number;
}
export interface Manifest {
  format: string;
  started_at: string;
  created_at: string;
  schema_version: number;
  tables: Table[];
  evidence: { root: string; objects: Evidence[]; missing: string[] };
}

/** The manifest of a download, its shape checked (every key inside the backup's prefix or the evidence root). */
export function readManifest(root: string): Manifest {
  const manifest = readManifestFile(root) as Manifest;
  if (manifest.format !== FORMAT) throw new RestoreError(`manifest.json: format is not ${FORMAT}`);
  if (
    !Array.isArray(manifest.tables) ||
    !Array.isArray(manifest.evidence?.objects) ||
    !Array.isArray(manifest.evidence.missing)
  )
    throw new RestoreError('manifest.json: no tables or evidence');
  for (const table of manifest.tables) {
    if (!/^[a-z_][a-z0-9_]*$/.test(table.name) || !table.columns.every((column) => /^[a-z_][a-z0-9_]*$/.test(column)))
      throw new RestoreError('manifest.json: an invalid table or column name');
    for (const part of table.parts)
      if (!safeKey(part.key) || !part.key.startsWith('backups/'))
        throw new RestoreError('a part key leaves the backup');
  }
  for (const object of manifest.evidence.objects)
    if (!safeKey(object.key)) throw new RestoreError('an evidence key leaves the download directory');
  return manifest;
}

/** Every part and evidence copy of a download checked against the manifest; the lines it prints. */
export function verifyDownload(root: string): { manifest: Manifest; lines: string[] } {
  const manifest = readManifest(root);
  const lines: string[] = [];
  for (const table of manifest.tables) {
    const rows = familyRows(root, { ...table, width: table.columns.length });
    lines.push(`PASS ${table.name} rows=${String(rows.length)} parts=${String(table.parts.length)}`);
  }
  for (const object of manifest.evidence.objects) {
    let data: Buffer;
    try {
      data = readFileSync(resolve(root, 'evidence', object.key));
    } catch {
      throw new RestoreError(`evidence ${object.key}: missing`);
    }
    if (data.byteLength !== object.bytes || sha256(data) !== object.sha256)
      throw new RestoreError(`evidence ${object.key}: SHA-256 differs from the manifest`);
  }
  lines.push(
    `PASS evidence objects=${String(manifest.evidence.objects.length)} missing_in_backup=${String(manifest.evidence.missing.length)}`,
  );
  return { manifest, lines };
}

/** The newest (latest.json) or the named backup into `root`, every file owner-only, then checked. */
function download(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args, BUCKET));
  const backup = chosenBackup(args, root, bucket, BACKUP_PREFIX, 'backups/2026-10-28T112300Z/');
  bucket.get(`${backup}manifest.json`, resolve(root, 'manifest.json'));
  const manifest = readManifest(root);
  fetchParts(
    bucket,
    root,
    backup,
    manifest.tables.flatMap((table) => table.parts.map((part) => part.key)),
  );
  for (const object of manifest.evidence.objects)
    bucket.get(`${EVIDENCE_ROOT}${object.key}`, resolve(root, 'evidence', object.key));
  return [`backup ${backup}`, ...verifyDownload(root).lines];
}

/** A checked download into `--bucket`: evidence, parts, then the manifest. */
function upload(root: string, args: string[]): string[] {
  const bucket = bucketThrough(APP, args, bucketOf(args));
  const { manifest, lines } = verifyDownload(root);
  for (const object of manifest.evidence.objects)
    bucket.put(
      `${EVIDENCE_ROOT}${object.key}`,
      resolve(root, 'evidence', object.key),
      object.key.endsWith('.jpg') ? 'image/jpeg' : 'application/json',
    );
  for (const table of manifest.tables)
    for (const part of table.parts) bucket.put(part.key, resolve(root, 'parts', part.key), 'application/gzip');
  const prefix = manifest.tables
    .flatMap((table) => table.parts)[0]
    ?.key.split('/')
    .slice(0, 2)
    .join('/');
  if (prefix === undefined) throw new RestoreError('the backup has no parts');
  bucket.put(`${prefix}/manifest.json`, resolve(root, 'manifest.json'), 'application/json');
  return [...lines, `uploaded ${prefix}/ to ${bucket.name}`];
}

runTool(
  import.meta.url,
  {
    download: (args) => download(privateDirectory(APP, required(args, 'download', '--out')), args),
    verify: (args) => verifyDownload(required(args, 'verify', '--in')).lines,
    upload: (args) => upload(required(args, 'upload', '--in'), args),
  },
  'the command failed',
);

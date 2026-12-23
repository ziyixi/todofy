/**
 * The second copy as a restore reads it (native-restore.ts): which snapshot is the newest complete one, what its files
 * are, and each file checked against the snapshot's own manifest. Everything goes through Storage's BackupObjects; a
 * failure is a code without names or content.
 */
import { contentHashOf, isCount, isRecord, manifestJson, type BackupObjects } from '@ziyixi/backup-copy';
import { within } from '@ziyixi/worker-kit/dependency';
import type { NativeBackupFile, NativeBackupManifest, NativeBackupObject } from './native-backup-format.ts';
import { FORMAT, listPage, MANIFEST_KEY, SNAPSHOTS_ROOT } from './second-copy.ts';
import { hex, sha256 } from './security.ts';

/** BackupObjects that also reads back. */
export type Copies = Required<BackupObjects>;
/** The largest file read whole: a snapshot's own files stay below it (native-backup-runner.ts). */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** One download, as dependencies.ts allows a call. */
const READ_MS = 120_000;
/** The snapshots of a listing are followed this many pages a step. */
const PAGES_PER_STEP = 40;

/** What Storage says when it cannot answer about this namespace yet. */
const REFUSALS: Readonly<Record<string, string>> = {
  CALLER_NOT_ALLOWED: 'caller_not_allowed',
  NOT_CONFIGURED: 'storage_not_connected',
  RESTORE_RUNNING: 'storage_restoring',
};

/** The copy cannot be read, or not yet: its message is the code. */
export class CopyError extends Error {
  override readonly name = 'CopyError';
}

/** One call of Storage; its refusals and its silence become codes. */
async function ask<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    throw new CopyError(REFUSALS[reason] ?? (reason === 'CURSOR_INVALID' ? 'cursor_invalid' : 'storage_error'));
  }
}

/** An object's body once its size is the expected one; null when the copy does not have it. */
export async function openFile(copies: Copies, key: string, bytes: number): Promise<ReadableStream<Uint8Array> | null> {
  const found = await ask(() => copies.get(key));
  if (found === null) return null;
  if (isRecord(found.metadata) && found.metadata.size_bytes === bytes) return found.body;
  await found.body.cancel();
  return null;
}

/** Whether the copy holds a file with the bytes the manifest describes. */
export async function isCopied(copies: Copies, { path, bytes, sha256: hash }: NativeBackupFile): Promise<boolean> {
  const body = await openFile(copies, path, bytes);
  if (body === null) return false;
  const digest = new crypto.DigestStream('SHA-256');
  await within('Storage', READ_MS, body.pipeTo(digest));
  return hex(new Uint8Array(await digest.digest)) === hash;
}

/** One of the snapshot's own files whole, with the bytes Dropbox was given. */
async function read(copies: Copies, key: string): Promise<Uint8Array<ArrayBuffer>> {
  const found = await ask(() => copies.get(key));
  if (found === null) throw new CopyError('file_missing');
  const { size_bytes: size, content_hash: hash } = isRecord(found.metadata) ? found.metadata : {};
  if (!isCount(size) || size > MAX_FILE_BYTES) {
    await found.body.cancel();
    throw new CopyError('file_invalid');
  }
  const bytes = new Uint8Array(await within('Storage', READ_MS, new Response(found.body).arrayBuffer()));
  if (bytes.byteLength !== size || (await contentHashOf(bytes)) !== hash) throw new CopyError('file_invalid');
  return bytes;
}

/** A file the manifest names, parsed, once it is the one the manifest describes. */
export async function readJson(copies: Copies, prefix: string, file: NativeBackupFile): Promise<unknown> {
  const bytes = await read(copies, prefix + file.path);
  if (bytes.byteLength !== file.bytes || (await sha256(bytes)) !== file.sha256) throw new CopyError('file_invalid');
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/** Where a listing of the snapshots is: its cursor, and the complete snapshots of the newest day it saw. */
export interface Listing {
  cursor: string;
  found: string[];
}
const dayOf = (prefix: string | undefined): string => prefix?.split('/')[1] ?? '';

/** Lists on; answers whether the namespace was read to its end. Only a snapshot with its manifest counts. */
export async function listOn(copies: Copies, listing: Listing): Promise<boolean> {
  for (let pages = 0; pages < PAGES_PER_STEP; pages++) {
    const page = await ask(() => listPage(copies, SNAPSHOTS_ROOT, listing.cursor));
    if (page === null) throw new CopyError('list_invalid');
    for (const { key } of page.objects.filter((object) => MANIFEST_KEY.test(object.key))) {
      const prefix = key.slice(0, -'manifest.json'.length);
      const [newer, same] = [dayOf(prefix) > dayOf(listing.found[0]), dayOf(prefix) === dayOf(listing.found[0])];
      if (newer) listing.found = [prefix];
      else if (same && !listing.found.includes(prefix)) listing.found.push(prefix);
    }
    listing.cursor = page.next;
    if (page.next === '') return true;
  }
  return false;
}

async function manifestOf(copies: Copies, prefix: string): Promise<NativeBackupManifest> {
  const text = new TextDecoder().decode(await read(copies, `${prefix}manifest.json`));
  const value = manifestJson(text, FORMAT);
  if (
    value?.version !== 2 ||
    !isCount(value.cut_seq) ||
    !Array.isArray(value.files) ||
    typeof value.created_at !== 'string' ||
    !Number.isFinite(Date.parse(value.created_at)) ||
    value.files.some(
      (file: unknown) =>
        !isRecord(file) ||
        typeof file.path !== 'string' ||
        !isCount(file.bytes) ||
        typeof file.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(file.sha256),
    )
  )
    throw new CopyError('manifest_invalid');
  return value as unknown as NativeBackupManifest;
}

/** The newest of a day's snapshots: their names say the day only. */
export async function newestOf(copies: Copies, found: readonly string[]): Promise<string> {
  let newest = { prefix: found[0] ?? '', at: '' };
  if (found.length > 1)
    for (const prefix of found) {
      const { created_at: at } = await manifestOf(copies, prefix);
      if (at > newest.at) newest = { prefix, at };
    }
  return newest.prefix;
}

/** A mail file and what the bucket is to hold of it. */
export interface MailFile extends NativeBackupFile {
  readonly key: string;
  readonly options: Pick<R2PutOptions, 'httpMetadata' | 'customMetadata'>;
}
/** A snapshot's files, sorted by what a restore does with them. */
export interface Snapshot {
  readonly prefix: string;
  readonly cutSeq: number;
  readonly mail: readonly MailFile[];
  readonly pages: readonly NativeBackupFile[];
  readonly control: NativeBackupFile;
  readonly deletions: NativeBackupFile;
}

/** The mail files with the metadata the bucket held them with, which only the source manifest has. */
function mailFiles(files: readonly NativeBackupFile[], sources: unknown): MailFile[] {
  const objects = isRecord(sources) && Array.isArray(sources.objects) ? (sources.objects as NativeBackupObject[]) : [];
  const metadata = new Map(objects.map((object) => [object.key, object]));
  return files.map((file) => {
    const source = metadata.get(file.object_key ?? '');
    if (source === undefined || source.size !== file.bytes) throw new CopyError('manifest_invalid');
    const { key, httpMetadata, customMetadata } = source;
    return { ...file, key, options: { httpMetadata, customMetadata } };
  });
}

export async function readSnapshot(copies: Copies, prefix: string): Promise<Snapshot> {
  const manifest = await manifestOf(copies, prefix);
  const of = (kind: NativeBackupFile['kind']) => manifest.files.filter((file) => file.kind === kind);
  const [[sources], [control], [deletions]] = [of('source_manifest'), of('control'), of('deletions')];
  if (sources === undefined || control === undefined || deletions === undefined)
    throw new CopyError('manifest_invalid');
  return {
    prefix,
    cutSeq: manifest.cut_seq,
    mail: mailFiles(of('object'), await readJson(copies, prefix, sources)),
    pages: of('database'),
    control,
    deletions,
  };
}

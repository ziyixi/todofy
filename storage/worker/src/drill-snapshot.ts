/**
 * Native snapshots in a second copy (docs/restore-drill.md): Mail Hero's copy holds no `backups/<job start>/` folders
 * but snapshots under `snapshots-v2/<date>/<id>/`, each with its `manifest.json` written last, and each object file
 * once at its own path under `objects/` (shared by every snapshot that names it). A drill of such a copy takes the
 * newest complete snapshot and checks every file its manifest names, the object files at their shared path, against
 * the manifest's size and SHA-256 (drill.ts CHECK_ONLY parts): the files are database pages and mail objects, not
 * rows the scratch could load, and Mail Hero's own tests restore them. Keys, sizes and hashes only; nothing is parsed.
 */
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { Dropbox } from './dropbox.ts';
import { providerRoot } from './keys.ts';

export const SNAPSHOT_FORMAT = 'mailhero.native-backup.v2';
export const SNAPSHOTS_ROOT = 'snapshots-v2';
/** Folders a listing reads at most (pages), dates tried for a complete snapshot, and snapshots read on one date. */
export const MAX_LIST_PAGES = 10;
const NEWEST_DATES = 3;
const MAX_DAY_SNAPSHOTS = 8;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SNAPSHOT = /^snapshots-v2\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\/$/;
const OBJECT_PATH = /^objects\/[0-9a-f]{64}\.bin$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface SnapshotFile {
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** A JSON object (not an array), and a whole count: the shared shape checks of the drill's manifests. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
/** A path without empty, `.` or `..` segments. */
export const isPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= 512 &&
  !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
const notFound = (error: unknown) => error instanceof RpcError && error.code === Code.NOT_FOUND;

/**
 * The files a snapshot's manifest names, each at its key in the copy (an object file at its own path, any other under
 * the snapshot's prefix); null when the manifest or a file is not a native snapshot's.
 */
export function snapshotFiles(manifest: Record<string, unknown>, backup: string): SnapshotFile[] | null {
  if (
    manifest.format !== SNAPSHOT_FORMAT ||
    manifest.version !== 2 ||
    !SNAPSHOT.test(backup) ||
    !Array.isArray(manifest.files)
  ) {
    return null;
  }
  const files: SnapshotFile[] = [];
  for (const file of manifest.files as unknown[]) {
    if (!isRecord(file) || !isPath(file.path) || !isCount(file.bytes) || typeof file.sha256 !== 'string') return null;
    if (!SHA256.test(file.sha256)) return null;
    const object = file.kind === 'object';
    if (object !== OBJECT_PATH.test(file.path)) return null;
    files.push({ key: object ? file.path : backup + file.path, bytes: file.bytes, sha256: file.sha256 });
  }
  return files;
}

/** The names of the entries of `tag` right under `path` (at most MAX_LIST_PAGES pages); null when `path` is not there. */
async function entryNames(
  dropbox: Pick<Dropbox, 'json'>,
  path: string,
  tag: 'folder' | 'file',
): Promise<string[] | null> {
  let answer: Record<string, unknown>;
  try {
    answer = await dropbox.json('files/list_folder', { path, recursive: false, include_deleted: false, limit: 2000 });
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
  const names: string[] = [];
  for (let page = 1; ; page += 1) {
    if (!Array.isArray(answer.entries)) throw new Error('PROVIDER_RESPONSE_INVALID');
    for (const entry of answer.entries as unknown[]) {
      if (isRecord(entry) && entry['.tag'] === tag && typeof entry.name === 'string') names.push(entry.name);
    }
    if (answer.has_more !== true || page >= MAX_LIST_PAGES) return names;
    answer = await dropbox.json('files/list_folder/continue', { cursor: answer.cursor });
  }
}

export function folderNames(dropbox: Pick<Dropbox, 'json'>, path: string): Promise<string[] | null> {
  return entryNames(dropbox, path, 'folder');
}

export function fileNames(dropbox: Pick<Dropbox, 'json'>, path: string): Promise<string[] | null> {
  return entryNames(dropbox, path, 'file');
}

/** When a manifest says its snapshot was made, for the newest of one date; -Infinity when it does not say. */
function createdAt(manifest: Uint8Array): number {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(manifest));
    const at = isRecord(value) && typeof value.created_at === 'string' ? Date.parse(value.created_at) : Number.NaN;
    return Number.isNaN(at) ? -Infinity : at;
  } catch {
    return -Infinity;
  }
}

/**
 * The newest complete snapshot of a copy, by date folder and then by its manifest's `created_at`: its prefix and its
 * manifest's bytes (`read`, null when absent); null when the copy has none.
 */
export async function newestSnapshot(
  dropbox: Pick<Dropbox, 'json'>,
  namespace: string,
  read: (key: string) => Promise<Uint8Array | null>,
): Promise<{ readonly backup: string; readonly manifest: Uint8Array } | null> {
  const root = providerRoot(namespace) + '/' + SNAPSHOTS_ROOT;
  const dates = (await folderNames(dropbox, root))?.filter((name) => DATE.test(name)) ?? [];
  for (const date of dates.sort().reverse().slice(0, NEWEST_DATES)) {
    const ids = ((await folderNames(dropbox, `${root}/${date}`)) ?? []).filter((name) => ID.test(name)).sort();
    let best: { backup: string; manifest: Uint8Array; at: number } | null = null;
    for (const id of ids.slice(0, MAX_DAY_SNAPSHOTS)) {
      const backup = `${SNAPSHOTS_ROOT}/${date}/${id}/`;
      const manifest = await read(backup + 'manifest.json');
      if (manifest === null) continue;
      const at = createdAt(manifest);
      if (best === null || at > best.at) best = { backup, manifest, at };
    }
    if (best !== null) return { backup: best.backup, manifest: best.manifest };
  }
  return null;
}

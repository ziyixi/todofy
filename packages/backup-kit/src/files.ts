/**
 * Files an app keeps in a bucket of its own and its rows name (Watch's page texts and pictures). A backup of the rows
 * (write.ts) copies each once under EVIDENCE_ROOT of the backup bucket, outside every backup's folder, and its manifest
 * lists them all, so a day costs only its new files:
 *
 *   evidence/<key>    the file, its SHA-256 in the object's metadata
 *
 * The table `backup_evidence` in the app's store records what was copied; no backup holds it. A file the app's bucket has
 * lost is listed as missing and stops nothing. After the retention the copies that no kept backup names are deleted.
 *
 * A restore puts the files back before the rows, so no row is seen before the files it names: each copy's SHA-256 is
 * checked, and a file the app's bucket already holds in the same size stays. A drill writes nothing: it reads and checks
 * every copy.
 */
import { BACKUP_ROOT, LATEST, type BackupStorage } from './job.ts';
import { MANIFEST, sha256Hex } from './verify.ts';

/** Where a bucket and its second copy hold files that many backups name (the manifest's `evidence`). */
export const EVIDENCE_ROOT = 'evidence/';
/** Files a step copies at most, and their bytes; and the keys it looks at, which cost no R2 call when copied before. */
export const FILES_PER_STEP = 40;
export const FILE_STEP_BYTES = 25_165_824; // 24 MiB (a literal, see write.ts's constants)
const KEYS_PER_STEP = 1000;
/** Files a restore's step looks at most: one the app's bucket still holds costs a HEAD. */
const LOOKS_PER_STEP = 200;

export const FILES_TABLE = 'backup_evidence';
const SCHEMA = `CREATE TABLE IF NOT EXISTS ${FILES_TABLE} (key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL)`;

export interface AppFiles {
  /** Where the app keeps them; without it every file is missing. */
  readonly bucket: R2Bucket | undefined;
  /**
   * The keys the rows name after `after`, in order, `limit` at most. A key never names two contents, and the app changes
   * no row while a job runs.
   */
  readonly keys: (sql: SqlStorage, after: string, limit: number) => string[];
}

export interface FileEntry {
  readonly key: string;
  readonly sha256: string;
  readonly bytes: number;
}
/** The manifest's `evidence`. */
export interface FileSection {
  readonly root: string;
  readonly objects: readonly FileEntry[];
  readonly missing: readonly string[];
}

/** A job's progress through the files, after its rows. */
export interface FilesCursor {
  /** The last key looked at. */
  after: string;
  missing: string[];
  done: boolean;
}
export const filesCursor = (): FilesCursor => ({ after: '', missing: [], done: false });

const recorded = (sql: SqlStorage, key: string): Pick<FileEntry, 'sha256' | 'bytes'> | undefined =>
  sql
    .exec<{ sha256: string; bytes: number }>(`SELECT sha256, bytes FROM ${FILES_TABLE} WHERE key = ?`, key)
    .toArray()[0];

function record(sql: SqlStorage, { key, sha256, bytes }: FileEntry): void {
  sql.exec(`INSERT OR REPLACE INTO ${FILES_TABLE} (key, sha256, bytes) VALUES (?, ?, ?)`, key, sha256, bytes);
}

/** One file as it is, from one bucket to the other. */
async function put(to: R2Bucket, key: string, data: ArrayBuffer, from: R2ObjectBody, sha256?: string): Promise<void> {
  await to.put(key, data, {
    httpMetadata: { contentType: from.httpMetadata?.contentType ?? 'application/octet-stream' },
    ...(sha256 === undefined ? {} : { customMetadata: { sha256 } }),
  });
}

/** One step: the next files the rows name that were not copied before. The cursor moves only after a file's copy. */
export async function copyFiles(
  files: AppFiles,
  cursor: FilesCursor,
  { sql }: Pick<BackupStorage, 'sql'>,
  bucket: R2Bucket,
): Promise<void> {
  if (cursor.after === '') {
    sql.exec(SCHEMA);
    // A bucket without latest.json is new or was emptied: it holds none of the copies the table records.
    if ((await bucket.head(LATEST)) === null) sql.exec(`DELETE FROM ${FILES_TABLE}`);
  }
  const keys = files.keys(sql, cursor.after, KEYS_PER_STEP);
  let reads = 0;
  let bytes = 0;
  for (const key of keys) {
    if (!recorded(sql, key)) {
      // A missing file's read counts too: a lost bucket must not cost a step a thousand calls.
      if (reads >= FILES_PER_STEP || bytes >= FILE_STEP_BYTES) return;
      reads += 1;
      const object = (await files.bucket?.get(key)) ?? null;
      if (object === null) cursor.missing.push(key);
      else {
        const data = await object.arrayBuffer();
        const sha256 = await sha256Hex(new Uint8Array(data));
        await put(bucket, EVIDENCE_ROOT + key, data, object, sha256);
        record(sql, { key, sha256, bytes: data.byteLength });
        bytes += data.byteLength;
      }
    }
    cursor.after = key;
  }
  cursor.done = keys.length < KEYS_PER_STEP;
}

/** The manifest's section: every file the rows name, as its copy was recorded. */
export function fileSection(files: AppFiles, { missing }: FilesCursor, sql: SqlStorage): FileSection {
  const lost = new Set(missing);
  const objects: FileEntry[] = [];
  for (let after = ''; ;) {
    const keys = files.keys(sql, after, KEYS_PER_STEP);
    for (const key of keys) {
      after = key;
      if (lost.has(key)) continue;
      const copy = recorded(sql, key);
      if (copy === undefined) throw new Error('evidence_not_copied');
      objects.push({ key, ...copy });
    }
    if (keys.length < KEYS_PER_STEP) break;
  }
  return { root: EVIDENCE_ROOT, objects, missing: [...lost].sort() };
}

const isEntry = (value: unknown): value is FileEntry => {
  const { key, sha256, bytes } = (value ?? {}) as Partial<Record<keyof FileEntry, unknown>>;
  return (
    typeof key === 'string' &&
    key !== '' &&
    key.length <= 1024 &&
    !key.startsWith('/') &&
    !key.split('/').includes('..') &&
    typeof sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(sha256) &&
    Number.isSafeInteger(bytes)
  );
};

/** A manifest's files, or null when the section is malformed; a manifest without one names none. */
export function manifestFiles(manifest: Readonly<Record<string, unknown>>): FileSection | null {
  const section = manifest.evidence as Partial<Record<keyof FileSection, unknown>> | undefined;
  if (section === undefined) return { root: EVIDENCE_ROOT, objects: [], missing: [] };
  const { root, objects, missing } = section;
  if (root !== EVIDENCE_ROOT || !Array.isArray(objects) || !objects.every(isEntry) || !Array.isArray(missing))
    return null;
  return { root, objects, missing: missing as string[] };
}

async function* listed(bucket: R2Bucket, options: R2ListOptions): AsyncGenerator<R2Objects> {
  let page = await bucket.list(options);
  yield page;
  while (page.truncated) {
    page = await bucket.list({ ...options, cursor: page.cursor });
    yield page;
  }
}

/** After the retention: deletes the copies that no complete backup in the bucket names. */
export async function pruneFiles({ sql }: Pick<BackupStorage, 'sql'>, bucket: R2Bucket): Promise<void> {
  const named = new Set<string>();
  for await (const { delimitedPrefixes } of listed(bucket, { prefix: BACKUP_ROOT, delimiter: '/' }))
    for (const prefix of delimitedPrefixes) {
      const manifest = await bucket.get(prefix + MANIFEST);
      if (manifest === null) continue;
      const files = manifestFiles(await manifest.json());
      if (files === null) throw new Error('manifest_invalid');
      for (const { key } of files.objects) named.add(key);
    }
  for await (const { objects } of listed(bucket, { prefix: EVIDENCE_ROOT })) {
    const doomed = objects.map(({ key }) => key).filter((key) => !named.has(key.slice(EVIDENCE_ROOT.length)));
    if (doomed.length === 0) continue;
    // The records first: a record left without its copy would be named by a later manifest.
    for (const key of doomed) sql.exec(`DELETE FROM ${FILES_TABLE} WHERE key = ?`, key.slice(EVIDENCE_ROOT.length));
    await bucket.delete(doomed);
  }
}

/** A restore's progress through the files, before its rows: how many it put back, found there, and could not. */
export interface FilesRestore {
  /** The next file; null once every one was looked at. */
  next: number | null;
  restored: number;
  present: number;
  missing: number;
  mismatched: number;
}
export const filesRestore = (): FilesRestore => ({ next: 0, restored: 0, present: 0, missing: 0, mismatched: 0 });

/** Whether the app's bucket still holds the file. */
async function holds(files: AppFiles, { key, bytes }: FileEntry): Promise<boolean> {
  return ((await files.bucket?.head(key)) ?? null)?.size === bytes;
}

/** The file's copy, checked, back into the app's bucket (a drill only checks): what became of it. */
async function putBack(
  files: AppFiles,
  file: FileEntry,
  bucket: R2Bucket,
  drill: boolean,
): Promise<'restored' | 'missing' | 'mismatched'> {
  const copy = await bucket.get(EVIDENCE_ROOT + file.key);
  if (copy === null) return 'missing';
  const data = await copy.arrayBuffer();
  if (data.byteLength !== file.bytes || (await sha256Hex(new Uint8Array(data))) !== file.sha256) return 'mismatched';
  if (drill) return 'restored';
  if (files.bucket === undefined) throw new Error('evidence_not_bound');
  await put(files.bucket, file.key, data, copy);
  return 'restored';
}

/** One step of a restore: the next files of the manifest. `state` moves on only after a file was looked at. */
export async function restoreFiles(
  files: AppFiles,
  state: FilesRestore,
  { sql, bucket, drill, section }: { sql: SqlStorage; bucket: R2Bucket; drill: boolean; section: FileSection },
): Promise<void> {
  sql.exec(SCHEMA);
  let copies = 0;
  let bytes = 0;
  for (let looks = 0; looks < LOOKS_PER_STEP && copies < FILES_PER_STEP && bytes < FILE_STEP_BYTES; looks += 1) {
    const next = state.next ?? 0;
    const file = section.objects[next];
    if (file === undefined) {
      // What the backup itself could not copy.
      if (!drill) state.missing += section.missing.length;
      state.next = null;
      return;
    }
    const became = !drill && (await holds(files, file)) ? 'present' : await putBack(files, file, bucket, drill);
    if (became !== 'present') {
      copies += 1;
      bytes += file.bytes;
    }
    // The next backup need not copy it again. One found present is: nothing here says its copy is still good.
    if (became === 'restored') record(sql, file);
    state[became] += 1;
    state.next = next + 1;
  }
}

/** A drill's check: every copy the manifest names is there, as it was written. */
export function filesCheck({ restored, missing, mismatched }: FilesRestore) {
  return { name: 'evidence', expected: restored + missing + mismatched, restored, ok: missing + mismatched === 0 };
}

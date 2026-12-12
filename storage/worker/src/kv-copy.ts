/**
 * Content-addressed deduplicated second copy (R2 `kv-copies/`) and cloud-side rolling retention (Dropbox `.storage-trash/`
 * via cleanup.ts) for the KV store's backups.
 *
 * Layout in both Dropbox (`kv-copies`) and R2 (`storage-backups/kv-copies/`):
 *   objects/<sha256>                             immutable content-addressed blob/segment (stored ONCE across all copies)
 *   manifests/<YYYY-MM-DDTHHMMSSZ>-base.json     daily base snapshot manifest listing its referenced objects
 *   manifests/<YYYY-MM-DDTHHMMSSZ>-delta.json    hourly delta manifest listing newly added objects since the base
 *
 * Deduplication: before streaming any object from Dropbox to R2, `kvCopyStep` calls `bucket.head(KV_COPY_ROOT + key)`.
 * If R2 already holds that SHA-256 object, zero bytes are re-downloaded or re-written, keeping 7+ copies at ~1x bytes.
 *
 * Cloud-side rolling retention: the VPS backup key (`KV_BACKUP_KEY`) has ZERO delete rights. After copying a new base
 * manifest, StorageState's Alarm runs:
 *   1. `kvCopyRetention(bucket, pinned)` in R2 — keeps the newest `KV_COPY_KEEP` complete base manifests plus any
 *      drill-proven `pinned` base manifest, plus every delta newer than the oldest kept base (or pointing to a kept base),
 *      plus the union of all `objects/<sha256>` referenced by kept manifests, and deletes only unkept old manifests and
 *      unreferenced objects.
 *   2. `startKvDropboxCleanup(...)` in Dropbox — computes the same unkept manifests and unreferenced objects in Dropbox,
 *      writes a `storage-cleanup-v1` manifest under `.storage-cleanup/kv-rolling-<ts>.json` rooted at the newest base
 *      manifest, enables cleanup for `kv-copies`, and starts `cleanup.ts` so deleted objects wait 14 days in
 *      `.storage-trash/` (restorable via Home `restore_trash`) before physical purge.
 *
 * Kept free of `cloudflare:workers` so Node tests and Lean retention contract tests import it directly.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  MANIFEST_FORMAT,
  MAX_ENTRIES,
  manifestKey,
  type Cleanup,
  type Entry,
  type Manifest as CleanupManifest,
} from './cleanup.ts';
import {
  DrillFailure,
  drillState,
  MAX_MANIFEST_BYTES,
  measured,
  provenBackup,
  readBounded,
  type DrillReason,
} from './drill.ts';
import type { Dropbox } from './dropbox.ts';
import { hex, providerPath, providerRoot } from './keys.ts';
import {
  KV_ANY_MANIFEST,
  KV_APP,
  KV_BASE_MANIFEST,
  KV_DELTA_MANIFEST,
  KV_NAMESPACE,
  KV_OBJECT_KEY,
  parseKvManifestBytes,
  type KvManifest,
  type KvManifestObject,
} from './kv-backup.ts';
import { objectMetadata } from './objects.ts';
import type { Quota } from './quota.ts';
import { retryDelay } from './vps-copy.ts';

export const KV_COPY_ROOT = 'kv-copies/';
export const KV_COPY_KEY = 'kv_copy';
const DAY_MS = 86_400_000;
export const KV_CHECK_MS = DAY_MS;
export const KV_COPY_STALE_MS = 3 * DAY_MS;
export const KV_COPY_KEEP = 7;
export const KV_STEP_OBJECTS = 16;
export const KV_STEP_BYTES = 64 << 20;
const MAX_LIST_PAGES = 20;
const KEEP_RUN: ReadonlySet<DrillReason> = new Set<DrillReason>(['provider_error', 'size_mismatch', 'sha256_mismatch']);

export interface KvCopyRun {
  readonly manifestKey: string;
  readonly kind: 'base' | 'delta';
  readonly manifest_sha256: string;
  readonly objects: number;
  next: number;
}

export interface KvCopyState {
  readonly since: number;
  at: number | null;
  copied: string | null;
  run: KvCopyRun | null;
  errors: number;
  due: number;
}

export interface KvCopyBucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string): Promise<R2ObjectBody | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object>;
  list(options?: R2ListOptions): Promise<R2Objects>;
  delete(keys: string | string[]): Promise<void>;
}

export interface KvSourceFile {
  readonly key: string;
  readonly revision: string;
  readonly sizeBytes: number;
  readonly contentHash: string;
}

export interface KvCopySource {
  /** Lists all manifest keys under `manifests/`, sorted ascending. */
  listManifests(): Promise<KvSourceFile[]>;
  /** Lists all object files under `objects/`, sorted ascending. */
  listObjects(): Promise<KvSourceFile[]>;
  /** Opens a file's body from the source namespace, or null if absent. */
  open(key: string): Promise<ReadableStream<Uint8Array> | null>;
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;

const log = (fields: Record<string, unknown>) => {
  console.log(JSON.stringify({ event: 'kv_copy', ...fields }));
};

export function kvCopyState(kv: Pick<Kv, 'get'>): KvCopyState | null {
  return kv.get<KvCopyState>(KV_COPY_KEY) ?? null;
}

export function kvCopyWanted(kv: Kv, now: number): void {
  const state = kvCopyState(kv);
  kv.put(
    KV_COPY_KEY,
    state === null
      ? ({ since: now, at: null, copied: null, run: null, errors: 0, due: now } satisfies KvCopyState)
      : { ...state, due: Math.min(state.due, now) },
  );
}

export function kvCopyDue(state: KvCopyState | null): number {
  return state?.due ?? Infinity;
}

/**
 * Pure retention planner shared by R2 `kvCopyRetention` and Dropbox cloud-side rolling cleanup.
 * Keeps the newest `keep` complete base manifests, the drill-proven `pinned` base manifest (if any),
 * every base manifest newer than the newest complete base (never happens for complete bases, kept defensively),
 * every delta whose `base_manifest` is kept OR whose timestamp is newer than the oldest kept base,
 * and every content-addressed object referenced by any kept manifest.
 */
export interface KvRetentionInput {
  readonly completeBases: readonly string[];
  readonly incompleteBases: readonly string[];
  readonly deltas: readonly { readonly key: string; readonly base_manifest: string | null }[];
  readonly allObjectKeys: readonly string[];
  readonly referencedByManifest: ReadonlyMap<string, readonly string[]>;
  readonly keep: number;
  readonly pinned?: string | undefined;
}

export function planKvRetention(input: KvRetentionInput): {
  readonly keptBases: ReadonlySet<string>;
  readonly deleteBases: string[];
  readonly deleteIncomplete: string[];
  readonly deleteDeltas: string[];
  readonly deleteObjects: string[];
} {
  const { completeBases, incompleteBases, deltas, allObjectKeys, referencedByManifest, keep, pinned } = input;
  const sortedBases = [...new Set(completeBases)].sort().reverse();
  const newestBase = sortedBases[0];
  const keptBases = new Set<string>(sortedBases.slice(0, keep));
  if (pinned !== undefined && sortedBases.includes(pinned)) keptBases.add(pinned);

  const keptBaseList = [...keptBases].sort();
  const oldestKeptBase = keptBaseList[0];
  const deleteBases = sortedBases.filter((key) => !keptBases.has(key) && newestBase !== undefined && key < newestBase);
  const deleteIncomplete = incompleteBases.filter((key) => newestBase !== undefined && key < newestBase);

  const keptManifests = new Set<string>(keptBases);
  const deleteDeltas: string[] = [];
  for (const delta of deltas) {
    const keepByBase = delta.base_manifest !== null && keptBases.has(delta.base_manifest);
    const keepByOrder = oldestKeptBase === undefined || delta.key >= oldestKeptBase;
    if (keepByBase || keepByOrder) keptManifests.add(delta.key);
    else if (newestBase !== undefined && delta.key < newestBase) deleteDeltas.push(delta.key);
  }

  const referenced = new Set<string>();
  let allReadable = true;
  for (const manifest of keptManifests) {
    const refs = referencedByManifest.get(manifest);
    if (refs === undefined) {
      // Defensive: if a kept manifest could not be read, never delete any content-addressed object.
      allReadable = false;
      break;
    }
    for (const obj of refs) referenced.add(obj);
  }
  const deleteObjects =
    !allReadable || newestBase === undefined ? [] : allObjectKeys.filter((objKey) => !referenced.has(objKey));

  return {
    keptBases,
    deleteBases: deleteBases.sort(),
    deleteIncomplete: deleteIncomplete.sort(),
    deleteDeltas: deleteDeltas.sort(),
    deleteObjects: deleteObjects.sort(),
  };
}

async function listR2Prefix(bucket: KvCopyBucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under kv-copies');
    const listed = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of listed.objects) keys.push(item.key);
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return keys;
}

/**
 * R2 retention for `kv-copies/`: keeps the newest `KV_COPY_KEEP` complete base manifests, the drill-proven `pinned`
 * base manifest, deltas attached to kept bases, and every content-addressed `objects/<sha256>` referenced by a kept
 * manifest. Deletes only unkept manifests and unreferenced objects. Returns the deleted base manifest keys (relative to
 * `KV_COPY_ROOT`). Registered in `contracts/backup-retention-v1/implementations.json`.
 */
export async function kvCopyRetention(bucket: KvCopyBucket, pinned?: string): Promise<string[]> {
  const manifestFullKeys = await listR2Prefix(bucket, KV_COPY_ROOT + 'manifests/');
  const objectFullKeys = await listR2Prefix(bucket, KV_COPY_ROOT + 'objects/');
  const completeBases: string[] = [];
  const incompleteBases: string[] = [];
  const deltas: { key: string; base_manifest: string | null }[] = [];
  const referenced = new Map<string, readonly string[]>();

  for (const fullKey of manifestFullKeys) {
    const key = fullKey.slice(KV_COPY_ROOT.length);
    if (!KV_ANY_MANIFEST.test(key)) continue;
    const obj = await bucket.get(fullKey);
    const parsed = obj === null ? null : parseKvManifestBytes(new TextEncoder().encode(await obj.text()));
    if (KV_BASE_MANIFEST.test(key)) {
      if (parsed === null || parsed.kind !== 'base') {
        incompleteBases.push(key);
        continue;
      }
      completeBases.push(key);
      referenced.set(
        key,
        parsed.objects.map((entry) => entry.key),
      );
    } else if (KV_DELTA_MANIFEST.test(key)) {
      if (parsed === null || parsed.kind !== 'delta') {
        incompleteBases.push(key);
        continue;
      }
      deltas.push({ key, base_manifest: parsed.base_manifest });
      referenced.set(
        key,
        parsed.objects.map((entry) => entry.key),
      );
    }
  }

  const objectKeys = objectFullKeys
    .map((fullKey) => fullKey.slice(KV_COPY_ROOT.length))
    .filter((key) => KV_OBJECT_KEY.test(key));
  const plan = planKvRetention({
    completeBases,
    incompleteBases,
    deltas,
    allObjectKeys: objectKeys,
    referencedByManifest: referenced,
    keep: KV_COPY_KEEP,
    pinned,
  });
  const toDelete = [...plan.deleteBases, ...plan.deleteIncomplete, ...plan.deleteDeltas, ...plan.deleteObjects].map(
    (key) => KV_COPY_ROOT + key,
  );
  for (let index = 0; index < toDelete.length; index += 1000) {
    await bucket.delete(toDelete.slice(index, index + 1000));
  }
  return [...plan.deleteBases, ...plan.deleteIncomplete].sort();
}

/** Streams a content-addressed object from Dropbox to R2 only if R2 does not already hold that SHA-256 key. */
async function copyDedupObject(source: KvCopySource, bucket: KvCopyBucket, item: KvManifestObject): Promise<boolean> {
  const targetKey = KV_COPY_ROOT + item.key;
  if ((await bucket.head(targetKey)) !== null) return false;
  const body = await source.open(item.key);
  if (body === null) throw new DrillFailure('part_missing');
  const counted = measured(body, { bytes: item.bytes, sha256: item.sha256 });
  const fixed = new FixedLengthStream(item.bytes);
  const pumping = counted.stream.pipeTo(fixed.writable);
  try {
    await bucket.put(targetKey, fixed.readable, {
      sha256: item.sha256,
      httpMetadata: { contentType: 'application/octet-stream' },
    });
  } catch (error) {
    await pumping.catch(() => undefined);
    const failure = counted.failure();
    if (failure !== null) throw failure;
    await counted.checked();
    throw error;
  }
  await pumping;
  await counted.checked();
  return true;
}

async function readManifest(source: KvCopySource, key: string): Promise<{ bytes: Uint8Array; parsed: KvManifest }> {
  const body = await source.open(key);
  if (body === null) throw new DrillFailure('part_missing');
  const bytes = await readBounded(body, MAX_MANIFEST_BYTES);
  const parsed = parseKvManifestBytes(bytes);
  if (parsed === null) throw new DrillFailure('manifest_invalid');
  return { bytes, parsed };
}

/** Plans the next uncopied manifest (newest base first, else newest delta newer than copied) from Dropbox. */
async function pickNextManifest(source: KvCopySource, bucket: KvCopyBucket): Promise<string | null> {
  const listed = (await source.listManifests()).map((file) => file.key).filter((key) => KV_ANY_MANIFEST.test(key));
  const bases = listed
    .filter((key) => KV_BASE_MANIFEST.test(key))
    .sort()
    .reverse();
  const newestBase = bases[0];
  if (newestBase !== undefined && (await bucket.head(KV_COPY_ROOT + newestBase)) === null) return newestBase;
  const deltas = listed
    .filter((key) => KV_DELTA_MANIFEST.test(key) && (newestBase === undefined || key > newestBase))
    .sort();
  for (const delta of deltas) {
    if ((await bucket.head(KV_COPY_ROOT + delta)) === null) return delta;
  }
  return null;
}

/**
 * Plans a `storage-cleanup-v1` manifest for Dropbox `kv-copies` rolling retention (pure function, no I/O).
 * Returns null when nothing should be retired.
 */
export interface KvDropboxCleanupInput {
  readonly manifests: readonly KvSourceFile[];
  readonly objects: readonly KvSourceFile[];
  readonly parsedManifests: ReadonlyMap<string, KvManifest>;
  readonly keep: number;
  readonly pinned?: string | undefined;
  readonly now: number;
}

export function buildKvDropboxCleanupManifest(input: KvDropboxCleanupInput): CleanupManifest | null {
  const { manifests, objects, parsedManifests, keep, pinned, now } = input;
  const manifestByKey = new Map(manifests.map((file) => [file.key, file]));
  const objectByKey = new Map(objects.map((file) => [file.key, file]));
  const completeBases: string[] = [];
  const deltas: { key: string; base_manifest: string | null }[] = [];
  const referenced = new Map<string, readonly string[]>();

  for (const file of manifests) {
    const parsed = parsedManifests.get(file.key);
    if (parsed === undefined) continue;
    referenced.set(
      file.key,
      parsed.objects.map((entry) => entry.key),
    );
    if (KV_BASE_MANIFEST.test(file.key) && parsed.kind === 'base') completeBases.push(file.key);
    else if (KV_DELTA_MANIFEST.test(file.key) && parsed.kind === 'delta')
      deltas.push({ key: file.key, base_manifest: parsed.base_manifest });
  }
  const newestBaseKey = [...completeBases].sort().reverse()[0];
  const newestBaseFile = newestBaseKey === undefined ? undefined : manifestByKey.get(newestBaseKey);
  if (newestBaseKey === undefined || newestBaseFile === undefined) return null;

  const plan = planKvRetention({
    completeBases,
    incompleteBases: [],
    deltas,
    allObjectKeys: objects.map((file) => file.key),
    referencedByManifest: referenced,
    keep,
    pinned,
  });
  const doomedFiles: KvSourceFile[] = [];
  for (const key of [...plan.deleteBases, ...plan.deleteDeltas]) {
    const file = manifestByKey.get(key);
    if (file !== undefined) doomedFiles.push(file);
  }
  for (const key of plan.deleteObjects) {
    const file = objectByKey.get(key);
    if (file !== undefined) doomedFiles.push(file);
  }
  if (doomedFiles.length === 0) return null;

  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'z')
    .toLowerCase();
  const manifestId = `kv-rolling-${stamp}`;
  const entries: Entry[] = doomedFiles.slice(0, MAX_ENTRIES).map((file) => ({
    key: file.key,
    revision: file.revision,
    size_bytes: file.sizeBytes,
    content_hash: file.contentHash,
  }));
  return {
    format: MANIFEST_FORMAT,
    manifest_id: manifestId,
    namespace: KV_NAMESPACE,
    created_at: new Date(now).toISOString(),
    roots: [{ namespace: KV_NAMESPACE, key: newestBaseFile.key, revision: newestBaseFile.revision }],
    entries,
  };
}

/**
 * Cloud-side Dropbox rolling retention for `kv-copies`: writes a `storage-cleanup-v1` manifest to Dropbox and hands
 * it to `cleanup.ts` so expired manifests and unreferenced objects enter the 14-day `.storage-trash/` grace period.
 * The VPS key never gets delete permission.
 */
export async function startKvDropboxCleanup(
  deps: {
    readonly source: KvCopySource;
    readonly dropbox: Pick<Dropbox, 'upload'>;
    readonly cleanup: Pick<Cleanup, 'active' | 'batch' | 'start'>;
    readonly quota: Pick<Quota, 'setCleanup'>;
  },
  pinned: string | undefined,
  now: number,
): Promise<string | null> {
  if (deps.cleanup.active() !== null) return null;
  const manifests = await deps.source.listManifests();
  const parsed = new Map<string, KvManifest>();
  for (const file of manifests) {
    if (!KV_ANY_MANIFEST.test(file.key)) continue;
    try {
      const read = await readManifest(deps.source, file.key);
      parsed.set(file.key, read.parsed);
    } catch {
      // Leave unparsed; planKvRetention conservatively preserves all objects if a kept manifest is unreadable.
    }
  }
  const objects = await deps.source.listObjects();
  const cleanupManifest = buildKvDropboxCleanupManifest({
    manifests,
    objects,
    parsedManifests: parsed,
    keep: KV_COPY_KEEP,
    pinned,
    now,
  });
  if (cleanupManifest === null) return null;
  if (deps.cleanup.batch(KV_NAMESPACE, cleanupManifest.manifest_id) !== null) return null;

  const payload = new TextEncoder().encode(JSON.stringify(cleanupManifest));
  await deps.dropbox.upload(
    {
      path: providerPath(KV_NAMESPACE, manifestKey(cleanupManifest.manifest_id)),
      mode: { '.tag': 'add' },
      autorename: false,
      strict_conflict: true,
      mute: true,
    },
    new ReadableStream({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    }),
  );
  deps.quota.setCleanup(KV_NAMESPACE, true);
  deps.cleanup.start(KV_NAMESPACE, cleanupManifest.manifest_id, 'kv-rolling', now);
  log({ dropbox_cleanup_started: cleanupManifest.manifest_id, entries: cleanupManifest.entries.length });
  return cleanupManifest.manifest_id;
}

async function listDropboxFolderFiles(
  dropbox: Pick<Dropbox, 'json'>,
  namespace: string,
  subpath: string,
): Promise<KvSourceFile[]> {
  const path = `${providerRoot(namespace)}/${subpath}`;
  let answer: Record<string, unknown>;
  try {
    answer = await dropbox.json('files/list_folder', { path, recursive: false, include_deleted: false, limit: 2000 });
  } catch {
    return [];
  }
  const files: KvSourceFile[] = [];
  for (let page = 1; ; page += 1) {
    if (!Array.isArray(answer.entries)) break;
    for (const entry of answer.entries as unknown[]) {
      if (typeof entry !== 'object' || entry === null || (entry as Record<string, unknown>)['.tag'] !== 'file')
        continue;
      const meta = objectMetadata(entry as Record<string, unknown>, namespace);
      files.push({
        key: meta.key,
        revision: meta.revision,
        sizeBytes: meta.sizeBytes,
        contentHash: meta.contentHash,
      });
    }
    if (answer.has_more !== true || page >= MAX_LIST_PAGES) break;
    answer = await dropbox.json('files/list_folder/continue', { cursor: answer.cursor });
  }
  return files.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

export function kvDropboxSource(dropbox: Pick<Dropbox, 'json' | 'download'>, namespace = KV_NAMESPACE): KvCopySource {
  return {
    listManifests: () => listDropboxFolderFiles(dropbox, namespace, 'manifests'),
    listObjects: () => listDropboxFolderFiles(dropbox, namespace, 'objects'),
    async open(key: string): Promise<ReadableStream<Uint8Array> | null> {
      try {
        const download = await dropbox.download(providerPath(namespace, key), null);
        if (!download.response.ok) {
          await download.response.body?.cancel();
          throw new Error('PROVIDER_RESPONSE_INVALID');
        }
        return (
          download.response.body ??
          new ReadableStream({
            start(controller) {
              controller.close();
            },
          })
        );
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'reason' in error && error.reason === 'NOT_FOUND')
          return null;
        throw error;
      }
    },
  };
}

interface KvCopyDeps {
  readonly kv: Kv;
  readonly source: KvCopySource;
  readonly bucket: KvCopyBucket;
  readonly dropbox?: Pick<Dropbox, 'upload'>;
  readonly cleanup?: Pick<Cleanup, 'active' | 'batch' | 'start'>;
  readonly quota?: Pick<Quota, 'setCleanup'>;
}

async function ensureKvRun(state: KvCopyState, deps: KvCopyDeps, now: number): Promise<KvCopyRun | null> {
  if (state.run !== null) return state.run;
  const nextKey = await pickNextManifest(deps.source, deps.bucket);
  if (nextKey === null) {
    state.errors = 0;
    state.due = now + KV_CHECK_MS;
    return null;
  }
  const { bytes, parsed } = await readManifest(deps.source, nextKey);
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new DrillFailure('too_large');
  state.run = {
    manifestKey: nextKey,
    kind: parsed.kind,
    manifest_sha256: hex(await crypto.subtle.digest('SHA-256', bytes)),
    objects: parsed.objects.length,
    next: 0,
  };
  return state.run;
}

async function pumpKvObjects(
  run: KvCopyRun,
  objects: readonly KvManifestObject[],
  deps: KvCopyDeps,
  save: () => void,
): Promise<{ readonly uploaded: number; readonly skipped: number }> {
  let copiedBytes = 0;
  let uploaded = 0;
  let skipped = 0;
  for (let taken = 0; taken < KV_STEP_OBJECTS; taken += 1) {
    const item = objects[run.next];
    if (item === undefined || (taken > 0 && copiedBytes + item.bytes > KV_STEP_BYTES)) break;
    if (await copyDedupObject(deps.source, deps.bucket, item)) {
      copiedBytes += item.bytes;
      uploaded += 1;
    } else {
      skipped += 1;
    }
    run.next += 1;
    save();
  }
  return { uploaded, skipped };
}

async function runKvBaseRetention(deps: KvCopyDeps, now: number): Promise<void> {
  const pinned = provenBackup(drillState(deps.kv), KV_APP);
  try {
    for (const deleted of await kvCopyRetention(deps.bucket, pinned)) log({ deleted });
  } catch (error) {
    log({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
  if (deps.dropbox === undefined || deps.cleanup === undefined || deps.quota === undefined) return;
  try {
    await startKvDropboxCleanup(
      { source: deps.source, dropbox: deps.dropbox, cleanup: deps.cleanup, quota: deps.quota },
      pinned,
      now,
    );
  } catch (error) {
    log({ dropbox_cleanup_error: error instanceof Error ? error.name : 'unknown' });
  }
}

/** One bounded Alarm step for `kv-copies`: deduplicated R2 second copy + R2 & Dropbox rolling retention on base completion. */
export async function kvCopyStep(deps: KvCopyDeps, now: number): Promise<void> {
  const state = kvCopyState(deps.kv);
  if (state === null || state.due > now) return;
  const save = () => {
    deps.kv.put(KV_COPY_KEY, state);
  };
  try {
    const run = await ensureKvRun(state, deps, now);
    if (run === null) return;
    const { bytes, parsed } = await readManifest(deps.source, run.manifestKey);
    if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== run.manifest_sha256)
      throw new DrillFailure('manifest_invalid');
    const { uploaded, skipped } = await pumpKvObjects(run, parsed.objects, deps, save);
    state.errors = 0;
    state.due = now;
    if (run.next < parsed.objects.length) return;
    await deps.bucket.put(KV_COPY_ROOT + run.manifestKey, bytes, {
      sha256: run.manifest_sha256,
      httpMetadata: { contentType: 'application/json' },
    });
    state.at = now;
    state.copied = run.manifestKey;
    state.run = null;
    log({ copied: run.manifestKey, kind: run.kind, uploaded, deduplicated: skipped });
    if (run.kind === 'base') await runKvBaseRetention(deps, now);
  } catch (error) {
    const reason: DrillReason = error instanceof DrillFailure ? error.reason : 'provider_error';
    if (!KEEP_RUN.has(reason)) state.run = null;
    state.errors += 1;
    state.due = now + retryDelay(state.errors);
    log({ failed: reason, ...(state.run === null ? {} : { manifest: state.run.manifestKey, next: state.run.next }) });
  } finally {
    save();
  }
}

/** ops-v1: `kv_copy_age_hours` and `kv_copy_stale` (warning, metric `has_copy`). */
export function kvCopyOps(state: KvCopyState | null, committed: number | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  if (state === null) return { counters, signals };
  if (state.at !== null) counters.kv_copy_age_hours = Math.max(Math.floor((now - state.at) / 3_600_000), 0);
  const last = state.at ?? state.since;
  if (committed !== null && committed > last && now - last > KV_COPY_STALE_MS) {
    signals.push({
      code: 'kv_copy_stale',
      severity: Severity.WARNING,
      metrics: { has_copy: state.at === null ? 0 : 1 },
    });
  }
  return { counters, signals };
}

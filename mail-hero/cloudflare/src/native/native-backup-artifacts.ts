import type { Env } from './types.ts';
import { retainedBackupKeys } from './backup-retention.ts';
export { isNativeBackupKey } from './backup-retention.ts';
import type { NativeBackupMarker } from './native-backup-format.ts';
export type { NativeBackupMarker as NativeVerifiedMarker } from './native-backup-format.ts';
import { assertBackupArtifactCapacity } from './backup-artifact-capacity.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SNAPSHOT_BYTES = 8 * 1024 ** 3;
const NATIVE_MANIFEST = /^snapshots-v2\/(\d{4}-\d{2}-\d{2})\/([0-9a-f-]{36})\/manifest\.json$/;
const LEGACY_ARCHIVE = /^snapshots\/\d{4}-\d{2}-\d{2}\/([0-9a-f-]{36})\.tar\.gz\.gpg$/;

interface Target {
  id: string;
  key: string;
  version: 1 | 2;
}
interface RotationCursor {
  version: 1;
  targets: Target[];
  index: number;
}
function fail(code: string): never {
  throw new Error(code);
}
const bucket = (env: Env): R2Bucket => env.BACKUP_STORE ?? fail('backup_store_unconfigured');

export function nativeSnapshotPrefix(id: string, date: string): string {
  if (!UUID.test(id) || !DATE.test(date)) fail('invalid_native_backup_identity');
  return `snapshots-v2/${date}/${id}/`;
}
/** A marker's fields as read from R2 metadata or a receipt's JSON, before they are checked. */
type MarkerFields = { readonly [Field in keyof NativeBackupMarker]?: unknown };
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const countIn = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** A verified marker: every field present and well formed, the key naming the manifest of the same backup. */
export function validNativeMarker(input: unknown): input is NativeBackupMarker {
  if (typeof input !== 'object' || input === null) return false;
  const value: MarkerFields = input;
  const id = text(value.backup_id),
    created = Date.parse(text(value.created_at)),
    verified = Date.parse(text(value.verified_at));
  return (
    value.version === 2 &&
    UUID.test(id) &&
    NATIVE_MANIFEST.exec(text(value.key))?.[2] === id &&
    HASH.test(text(value.sha256)) &&
    HASH.test(text(value.manifest_sha256)) &&
    value.proof === 'native_readback_verified' &&
    Number.isFinite(created) &&
    Number.isFinite(verified) &&
    verified >= created &&
    countIn(value.size_bytes, 1, MAX_SNAPSHOT_BYTES) &&
    countIn(value.object_count, 1, 50_000)
  );
}

/** Reserve a known bounded copy size before writing any objects. */
export async function reserveNativeBackup(env: Env, id: string, date: string, estimatedBytes: number): Promise<void> {
  nativeSnapshotPrefix(id, date);
  if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes < 1 || estimatedBytes > MAX_SNAPSHOT_BYTES)
    fail('native_backup_capacity_limit');
  const store = bucket(env),
    name = `pending-v2/${id}.json`;
  const existing = await store.get(name);
  if (existing) {
    if (existing.size > 4096) fail('native_backup_reservation_invalid');
    const saved = await existing.json<{ date: string; size_bytes: number }>();
    if (saved.date !== date || saved.size_bytes !== estimatedBytes) fail('native_backup_reservation_conflict');
    return;
  }
  await assertBackupArtifactCapacity(env, estimatedBytes);
  await store.put(name, JSON.stringify({ version: 2, backup_id: id, date, size_bytes: estimatedBytes }), {
    customMetadata: { size_bytes: String(estimatedBytes), backup_id: id },
    httpMetadata: { contentType: 'application/json' },
  });
}

/** Only the native runner calls this after its durable lease commit. This is a
 * completion index for listing and rotation. A manual snapshot (backup_now) is marked
 * `trigger=manual`, so the rotation keeps it apart from the scheduled ones. */
export async function writeNativeVerifiedMarker(env: Env, marker: NativeBackupMarker, manual = false): Promise<void> {
  if (!validNativeMarker(marker)) fail('native_backup_marker_invalid');
  const store = bucket(env),
    manifest = await store.head(marker.key);
  if (
    !manifest ||
    manifest.customMetadata?.sha256 !== marker.sha256 ||
    manifest.customMetadata.manifest_sha256 !== marker.manifest_sha256 ||
    manifest.customMetadata.backup_id !== marker.backup_id
  )
    fail('native_backup_manifest_mismatch');
  await store.put(`verified-v2/${marker.backup_id}.json`, JSON.stringify(marker), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      key: marker.key,
      backup_id: marker.backup_id,
      sha256: marker.sha256,
      manifest_sha256: marker.manifest_sha256,
      size_bytes: String(marker.size_bytes),
      created_at: marker.created_at,
      verified_at: marker.verified_at,
      object_count: String(marker.object_count),
      proof: marker.proof,
      ...(manual ? { trigger: 'manual' } : {}),
    },
  });
  await store.delete(`pending-v2/${marker.backup_id}.json`);
}

/** A receipt's snapshot, with its capture time and the receipt's metadata. */
type Confirmed = Target & { uploaded: Date; customMetadata: Record<string, string> };

/** The snapshot a verified receipt confirms, when the receipt's fields, its artifact's metadata and its capture time
 * all agree; null otherwise. */
/** What a receipt names (backup ID, snapshot key, generation) and its metadata, when its fields are well formed and
 * agree with its own key; null otherwise. */
function receiptTarget(receipt: R2Object): (Target & { meta: Record<string, string> }) | null {
  const meta = receipt.customMetadata,
    id = meta?.backup_id,
    key = meta?.key;
  if (!id || !UUID.test(id) || !key || !HASH.test(meta.sha256 ?? '') || !HASH.test(meta.manifest_sha256 ?? ''))
    return null;
  const match = NATIVE_MANIFEST.exec(key),
    version = match ? 2 : 1;
  if (
    version === 2
      ? match?.[2] !== id || receipt.key !== `verified-v2/${id}.json` || meta.proof !== 'native_readback_verified'
      : LEGACY_ARCHIVE.exec(key)?.[1] !== id || receipt.key !== `verified/${id}.json`
  )
    return null;
  return { id, key, version, meta };
}

async function confirmedReceipt(store: R2Bucket, receipt: R2Object): Promise<Confirmed | null> {
  const target = receiptTarget(receipt);
  if (target === null) return null;
  const { id, key, version, meta } = target;
  const artifact = await store.head(key);
  if (
    !artifact ||
    artifact.customMetadata?.backup_id !== id ||
    artifact.customMetadata.sha256 !== meta.sha256 ||
    artifact.customMetadata.manifest_sha256 !== meta.manifest_sha256
  )
    return null;
  const capturedAt = version === 2 ? new Date(meta.created_at ?? '') : artifact.uploaded;
  if (!Number.isFinite(capturedAt.getTime())) return null;
  return { version, id, key, uploaded: capturedAt, customMetadata: meta };
}

async function rotationPlan(env: Env, currentID: string): Promise<RotationCursor> {
  const store = bucket(env),
    [legacy, native] = await Promise.all([
      store.list({ prefix: 'verified/', limit: 100, include: ['customMetadata'] }),
      store.list({ prefix: 'verified-v2/', limit: 100, include: ['customMetadata'] }),
    ]);
  if (legacy.truncated || native.truncated) fail('backup_inventory_requires_review');
  const confirmed: Confirmed[] = [];
  for (const receipt of [...legacy.objects, ...native.objects]) {
    const item = await confirmedReceipt(store, receipt);
    if (item) confirmed.push(item);
  }
  const current = confirmed.find((item) => item.id === currentID && item.version === 2);
  const currentKey = current?.key ?? fail('verified_native_backup_required');
  const retained = retainedBackupKeys(confirmed);
  retained.add(currentKey);
  return {
    version: 1,
    targets: confirmed.filter((item) => !retained.has(item.key)).map(({ id, key, version }) => ({ id, key, version })),
    index: 0,
  };
}
/** A deletion target of a stored plan: a backup ID and the key of that backup's snapshot (manifest or archive). */
function isTarget(value: unknown): value is Target {
  if (typeof value !== 'object' || value === null) return false;
  const { id, key, version } = value as { readonly [Field in keyof Target]?: unknown };
  if (typeof id !== 'string' || !UUID.test(id) || typeof key !== 'string') return false;
  return version === 2 ? NATIVE_MANIFEST.exec(key)?.[2] === id : version === 1 && LEGACY_ARCHIVE.exec(key)?.[1] === id;
}
/** A stored rotation plan, checked before any deletion it names. */
function isCursor(value: unknown): value is RotationCursor {
  if (typeof value !== 'object' || value === null) return false;
  const { version, targets, index } = value as { readonly [Field in keyof RotationCursor]?: unknown };
  return (
    version === 1 &&
    Array.isArray(targets) &&
    targets.length <= 200 &&
    typeof index === 'number' &&
    Number.isSafeInteger(index) &&
    index >= 0 &&
    index <= targets.length &&
    targets.every(isTarget)
  );
}
function checkedCursor(value: unknown): RotationCursor {
  if (!isCursor(value)) return fail('native_backup_rotation_invalid');
  return value;
}

/** Persist the returned plan before the next call. Subsequent calls delete at
 * most one page; repeating a step after a crash cannot delete the new snapshot. */
export async function pruneNativeBackupsStep(
  env: Env,
  currentID: string,
  value?: unknown,
): Promise<{ done: boolean; cursor?: unknown }> {
  if (!UUID.test(currentID)) fail('invalid_native_backup_identity');
  if (value === undefined) {
    const cursor = await rotationPlan(env, currentID);
    return cursor.targets.length ? { done: false, cursor } : { done: true };
  }
  const cursor = checkedCursor(value),
    target = cursor.targets[cursor.index];
  if (!target) return { done: true };
  if (target.id === currentID) fail('native_backup_rotation_current');
  const store = bucket(env);
  if (target.version === 1) {
    await store.delete(target.key);
    await store.delete(`verified/${target.id}.json`);
    cursor.index++;
  } else {
    // Removing the index first prevents advertising a partially pruned copy.
    await store.delete(`verified-v2/${target.id}.json`);
    const prefix = target.key.slice(0, -'manifest.json'.length);
    const page = await store.list({ prefix, limit: 100 });
    if (page.objects.length) await store.delete(page.objects.map((item) => item.key));
    if (!page.truncated) cursor.index++;
  }
  return cursor.index === cursor.targets.length ? { done: true } : { done: false, cursor };
}

/** Cleanup only this runner's failed prefix; independent deletion records and
 * every other snapshot remain untouched. No success marker may be present. */
export async function abandonNativeBackupStep(env: Env, id: string, date: string): Promise<boolean> {
  const prefix = nativeSnapshotPrefix(id, date),
    store = bucket(env);
  if (await store.head(`verified-v2/${id}.json`)) fail('verified_native_backup_cleanup_refused');
  const page = await store.list({ prefix, limit: 100 });
  if (page.objects.length) await store.delete(page.objects.map((item) => item.key));
  if (page.truncated) return false;
  await store.delete(`pending-v2/${id}.json`);
  return true;
}

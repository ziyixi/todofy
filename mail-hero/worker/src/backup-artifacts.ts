import { readCapped } from '@ziyixi/proto/read-capped';
import type { Env } from './types.ts';
import { backupStatus } from './backup.ts';
import { HttpError } from './security.ts';
import { isNativeBackupKey, retainedBackupKeys } from './backup-retention.ts';
export { retainedBackupKeys } from './backup-retention.ts';
import { snapshotFiles, validNativeMarker } from './native-backup-artifacts.ts';
import { contentKey, isContentKey, type NativeBackupMarker } from './native-backup-format.ts';
import { assertBackupArtifactCapacity } from './backup-artifact-capacity.ts';
import { archivePage, hasArchive } from './deletion-journal.ts';
import { startAt } from './r2.ts';

const PART_SIZE = 16 * 1024 * 1024,
  MAX_SIZE = 8 * 1024 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^snapshots\/\d{4}-\d{2}-\d{2}\/([0-9a-f-]{36})\.tar\.gz\.gpg$/;
const HASH = /^[0-9a-f]{64}$/;
function fail(status: number, code: string): never {
  throw new HttpError(status, code, code);
}
function bucket(env: Env): R2Bucket {
  return env.BACKUP_STORE ?? fail(503, 'backup_store_unconfigured');
}
/** A request body's JSON object, before its fields are checked. */
type Input = Record<string, unknown>;
function isObject(value: unknown): value is Input {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const matches = (pattern: RegExp, value: unknown): value is string => typeof value === 'string' && pattern.test(value);
async function body(request: Request): Promise<Input> {
  if (request.body === null) return fail(400, 'invalid_backup_request');
  const bytes = (await readCapped(request.body, 64 * 1024)) ?? fail(413, 'backup_request_too_large');
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isObject(value)) return fail(400, 'invalid_backup_request');
    return value;
  } catch {
    return fail(400, 'invalid_backup_request');
  }
}
/** The backup ID in a snapshot key (every key that reaches here passed validKey or matched KEY). */
function keyID(key: string): string {
  return KEY.exec(key)?.[1] ?? fail(400, 'invalid_backup_key');
}
function validKey(key: unknown): string {
  if (typeof key !== 'string' || key.trim() !== key || !KEY.test(key) || !UUID.test(KEY.exec(key)?.[1] ?? ''))
    fail(400, 'invalid_backup_key');
  return key;
}
interface Upload {
  key: string;
  upload_id: string;
  backup_id: string;
  size_bytes: number;
  sha256: string;
  manifest_sha256: string;
  created_at: string;
}
async function upload(env: Env, key: unknown, uploadID: unknown): Promise<Upload> {
  const valid = validKey(key),
    record = await bucket(env).get(`uploads/${keyID(valid)}.json`);
  if (!record) return fail(404, 'backup_upload_not_found');
  const value = await record.json<Upload>();
  if (value.key !== valid || value.upload_id !== uploadID) fail(409, 'backup_upload_mismatch');
  return value;
}
async function ready(env: Env, id: string): Promise<void> {
  const value = await backupStatus(env);
  if (value.backup_id !== id || value.state !== 'ready' || !value.paused) fail(409, 'backup_not_ready_or_expired');
  if (value.executor === 'native') fail(409, 'native_backup_owned');
}
function metadata(value: Upload): Record<string, string> {
  return {
    backup_id: value.backup_id,
    sha256: value.sha256,
    manifest_sha256: value.manifest_sha256,
    created_at: value.created_at,
  };
}
/** The independently stored journal survives loss or rollback of the live D1.
 * It deliberately contains only random IDs, scope and timestamps. The time is also metadata, so that a snapshot reads
 * the journal from its listing (deletion-journal.ts). */
export async function recordDeletion(env: Env, id: string, scope: 'raw' | 'content', deletedAt: string): Promise<void> {
  if (!env.BACKUP_STORE) return;
  if (!UUID.test(id) || !Number.isFinite(Date.parse(deletedAt))) throw new Error('invalid_deletion_record');
  await env.BACKUP_STORE.put(
    `deletion-journal/${id}/${scope}.json`,
    JSON.stringify({ id, scope, deleted_at: deletedAt }),
    { httpMetadata: { contentType: 'application/json' }, customMetadata: { deleted_at: deletedAt } },
  );
}
/** What one route gets: the request, its URL and the private backup bucket. */
interface Call {
  readonly request: Request;
  readonly env: Env;
  readonly url: URL;
  readonly store: R2Bucket;
}
function respond(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

/** A new upload's identity, size and hashes, checked. */
interface Artifact {
  backup_id: string;
  sha256: string;
  manifest_sha256: string;
  size_bytes: number;
}
function artifactOf(input: Input): Artifact {
  const { backup_id, sha256, manifest_sha256, size_bytes } = input;
  if (
    !matches(UUID, backup_id) ||
    !matches(HASH, sha256) ||
    !matches(HASH, manifest_sha256) ||
    typeof size_bytes !== 'number' ||
    !Number.isSafeInteger(size_bytes) ||
    size_bytes < 1 ||
    size_bytes > MAX_SIZE
  )
    return fail(400, 'invalid_backup_artifact');
  return { backup_id, sha256, manifest_sha256, size_bytes };
}
async function begin({ request, env, store }: Call): Promise<Response> {
  const input = artifactOf(await body(request));
  await ready(env, input.backup_id);
  const existing = await store.get(`uploads/${input.backup_id}.json`);
  if (existing) {
    const value = await existing.json<Upload>();
    if (
      value.sha256 !== input.sha256 ||
      value.size_bytes !== input.size_bytes ||
      value.manifest_sha256 !== input.manifest_sha256
    )
      fail(409, 'backup_upload_conflict');
    return respond({ ...value, part_size: PART_SIZE });
  }
  // Bound abandoned uploads and temporary storage. Recovery uses /abort;
  // normal failure cleanup does not touch completed snapshots.
  try {
    await assertBackupArtifactCapacity(env, input.size_bytes);
  } catch (error) {
    fail(
      409,
      error instanceof Error && /^backup_[a-z_]+$/.test(error.message) ? error.message : 'backup_capacity_unavailable',
    );
  }
  const created = new Date().toISOString(),
    key = `snapshots/${created.slice(0, 10)}/${input.backup_id}.tar.gz.gpg`;
  if (await store.head(key)) fail(409, 'backup_artifact_already_exists');
  const value: Upload = {
    key,
    upload_id: '',
    backup_id: input.backup_id,
    size_bytes: input.size_bytes,
    sha256: input.sha256,
    manifest_sha256: input.manifest_sha256,
    created_at: created,
  };
  const multi = await store.createMultipartUpload(key, {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: metadata(value),
  });
  value.upload_id = multi.uploadId;
  await store.put(`uploads/${input.backup_id}.json`, JSON.stringify(value));
  return respond({ ...value, part_size: PART_SIZE }, 201);
}
async function part({ request, env, url, store }: Call): Promise<Response> {
  const value = await upload(env, url.searchParams.get('key'), url.searchParams.get('upload_id'));
  await ready(env, value.backup_id);
  const number = Number(url.searchParams.get('part_number')),
    count = Math.ceil(value.size_bytes / PART_SIZE);
  if (!Number.isInteger(number) || number < 1 || number > count || !request.body)
    return fail(400, 'invalid_backup_part');
  const expected = number === count ? value.size_bytes - (count - 1) * PART_SIZE : PART_SIZE;
  if (Number(request.headers.get('Content-Length')) !== expected) fail(400, 'backup_part_size_mismatch');
  // FixedLengthStream catches under/overflow without buffering archive bytes
  // in the 128 MiB Worker isolate.
  const fixed = new FixedLengthStream(expected),
    pipe = request.body.pipeTo(fixed.writable);
  pipe.catch(() => {});
  try {
    const result = await store.resumeMultipartUpload(value.key, value.upload_id).uploadPart(number, fixed.readable);
    await pipe;
    return respond(result);
  } catch (error) {
    fixed.readable.cancel().catch(() => {});
    throw error;
  }
}
/** Part `index` of a completion: numbered in order, with an R2 etag. */
function isUploadedPart(value: unknown, index: number): value is R2UploadedPart {
  return isObject(value) && value.partNumber === index + 1 && matches(/^[\w-]{1,200}$/, value.etag);
}
async function complete({ request, env, store }: Call): Promise<Response> {
  const input = await body(request),
    value = await upload(env, input.key, input.upload_id);
  await ready(env, value.backup_id);
  const count = Math.ceil(value.size_bytes / PART_SIZE),
    parts: unknown = input.parts;
  if (!Array.isArray(parts) || parts.length !== count || !parts.every(isUploadedPart))
    return fail(400, 'invalid_backup_parts');
  const result = await store.resumeMultipartUpload(value.key, value.upload_id).complete(parts);
  if (result.size !== value.size_bytes) fail(409, 'backup_artifact_size_mismatch');
  await store.delete(`uploads/${value.backup_id}.json`);
  return respond({
    key: value.key,
    size_bytes: result.size,
    sha256: value.sha256,
    manifest_sha256: value.manifest_sha256,
  });
}
async function abort({ request, env, store }: Call): Promise<Response> {
  const input = await body(request),
    value = await upload(env, input.key, input.upload_id);
  await store.resumeMultipartUpload(value.key, value.upload_id).abort();
  await store.delete(`uploads/${value.backup_id}.json`);
  return respond({ aborted: true });
}
async function object({ request, url, store }: Call): Promise<Response> {
  const requested = url.searchParams.get('key'),
    key = isNativeBackupKey(requested) || isContentKey(requested) ? requested : validKey(requested);
  const found = request.method === 'HEAD' ? await store.head(key) : await store.get(key);
  if (!found) return fail(404, 'backup_artifact_missing');
  return new Response('body' in found ? (found as R2ObjectBody).body : null, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(found.size),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Content-SHA256': found.customMetadata?.sha256 ?? '',
      ETag: found.httpEtag,
    },
  });
}
async function list({ url, store }: Call): Promise<Response> {
  const page = await store.list({
    prefix: 'snapshots/',
    limit: 100,
    ...startAt(url.searchParams.get('cursor')),
    include: ['customMetadata'],
  });
  return respond({
    objects: page.objects.map((o) => ({
      key: o.key,
      size: o.size,
      uploaded: o.uploaded.toISOString(),
      customMetadata: o.customMetadata ?? {},
    })),
    truncated: page.truncated,
    cursor: page.truncated ? page.cursor : null,
  });
}
async function listNative({ url, store }: Call): Promise<Response> {
  const page = await store.list({
    prefix: 'verified-v2/',
    limit: 100,
    ...startAt(url.searchParams.get('cursor')),
    include: ['customMetadata'],
  });
  const items = page.objects
    .map((o) => {
      const m = o.customMetadata ?? {};
      return {
        version: 2 as const,
        backup_id: m.backup_id,
        key: m.key,
        sha256: m.sha256,
        manifest_sha256: m.manifest_sha256,
        created_at: m.created_at,
        verified_at: m.verified_at,
        size_bytes: Number(m.size_bytes),
        object_count: Number(m.object_count),
        proof: m.proof,
      };
    })
    .filter(validNativeMarker);
  return respond({ version: 2, items, cursor: page.truncated ? page.cursor : null, complete: !page.truncated });
}
/** A cursor of the list-v2-objects route that goes on in the snapshot's manifest, after the last page of its own files. */
const SHARED_CURSOR = 'shared:';
const SHARED_PAGE = 1000;
/** The mail files whose bytes the snapshot shares with others (`content/`): each with the path its manifest gives it,
 * since files with the same bytes have the same key. */
async function sharedPage(store: R2Bucket, marker: NativeBackupMarker, offset: number): Promise<Response> {
  if (!Number.isSafeInteger(offset) || offset < 0) return fail(400, 'invalid_backup_request');
  const files = await snapshotFiles(store, marker).catch(() => fail(409, 'native_backup_inventory_invalid'));
  const shared = files.filter((file) => file.shared === true);
  const objects = shared.slice(offset, offset + SHARED_PAGE).map(({ path, bytes, sha256 }) => ({
    key: contentKey(sha256),
    path,
    size: bytes,
    customMetadata: { backup_id: marker.backup_id, sha256 },
  }));
  const next = offset + SHARED_PAGE < shared.length ? SHARED_CURSOR + String(offset + SHARED_PAGE) : null;
  return respond({ version: 2, objects, cursor: next, complete: next === null });
}
/** A verified snapshot's files: its own under its prefix, then the mail files its manifest shares with others. */
async function listNativeObjects({ url, store }: Call): Promise<Response> {
  const id = url.searchParams.get('backup_id') ?? '';
  if (!UUID.test(id)) fail(400, 'invalid_native_backup_identity');
  const receipt = await store.get(`verified-v2/${id}.json`);
  if (!receipt || receipt.size > 4096) return fail(404, 'verified_native_backup_missing');
  const marker: unknown = await receipt.json();
  if (!validNativeMarker(marker) || marker.backup_id !== id) return fail(409, 'native_backup_marker_invalid');
  const cursor = url.searchParams.get('cursor');
  if (cursor?.startsWith(SHARED_CURSOR))
    return sharedPage(store, marker, Number(cursor.slice(SHARED_CURSOR.length) || NaN));
  const prefix = marker.key.slice(0, -'manifest.json'.length);
  const page = await store.list({
    prefix,
    limit: 100,
    ...startAt(cursor),
    include: ['customMetadata'],
  });
  const objects = [];
  for (const o of page.objects) {
    const sha256 = o.customMetadata?.sha256 ?? '';
    if (
      !isNativeBackupKey(o.key) ||
      !o.key.startsWith(prefix) ||
      o.customMetadata?.backup_id !== id ||
      !HASH.test(sha256)
    )
      return fail(409, 'native_backup_inventory_invalid');
    objects.push({ key: o.key, size: o.size, customMetadata: { backup_id: id, sha256 } });
  }
  return respond({ version: 2, objects, cursor: page.truncated ? page.cursor : `${SHARED_CURSOR}0`, complete: false });
}
/** A cursor of the deletions route that goes on in the archive, after the journal's last page. */
const ARCHIVE_CURSOR = 'archive:';
/** Every deletion: the journal's pages, then the archive's. Entries only move from the first to the second, so a reader
 * cannot miss one that moves while it reads. */
async function deletions({ url, store }: Call): Promise<Response> {
  const cursor = url.searchParams.get('cursor') ?? undefined;
  if (cursor?.startsWith(ARCHIVE_CURSOR)) {
    const archived = await archivePage(store, cursor.slice(ARCHIVE_CURSOR.length));
    const next = archived.cursor === null ? null : ARCHIVE_CURSOR + archived.cursor;
    return respond({ items: archived.items, cursor: next, complete: next === null });
  }
  const page = await store.list({ prefix: 'deletion-journal/', limit: 20, ...startAt(cursor) });
  const items: unknown[] = [];
  for (const entry of page.objects) {
    const value = await store.get(entry.key);
    if (!value) return fail(503, 'deletion_journal_incomplete');
    items.push(await value.json());
  }
  const next = page.truncated ? page.cursor : (await hasArchive(store)) ? ARCHIVE_CURSOR : null;
  return respond({ items, cursor: next, complete: next === null });
}
/** The legacy snapshots listed (one page), and those a receipt confirms with the same backup and hashes. */
async function confirmedSnapshots(store: R2Bucket): Promise<{ listed: number; confirmed: R2Object[] }> {
  const page = await store.list({ prefix: 'snapshots/', limit: 100, include: ['customMetadata'] });
  const receipts = await store.list({ prefix: 'verified/', limit: 100, include: ['customMetadata'] });
  if (page.truncated || receipts.truncated) fail(409, 'backup_inventory_requires_review');
  // Each receipt by the snapshot key it confirms (a receipt naming no key confirms none).
  const verified = new Map<string, Record<string, string>>();
  for (const { key, customMetadata: meta } of receipts.objects) {
    if (meta?.backup_id && key === `verified/${meta.backup_id}.json` && meta.key !== undefined)
      verified.set(meta.key, meta);
  }
  const confirmed = page.objects.filter((o) => {
    const proof = verified.get(o.key),
      meta = o.customMetadata,
      id = KEY.exec(o.key)?.[1];
    return (
      id !== undefined &&
      proof !== undefined &&
      meta?.backup_id === id &&
      proof.backup_id === meta.backup_id &&
      HASH.test(meta.sha256 ?? '') &&
      HASH.test(meta.manifest_sha256 ?? '') &&
      proof.sha256 === meta.sha256 &&
      proof.manifest_sha256 === meta.manifest_sha256
    );
  });
  return { listed: page.objects.length, confirmed };
}
async function prune({ request, env, store }: Call): Promise<Response> {
  const input = await body(request),
    status = await backupStatus(env),
    { backup_id: id, manifest_sha256: manifest } = status;
  if (
    status.state !== 'remote_verified' ||
    id === null ||
    id !== input.backup_id ||
    manifest === undefined ||
    manifest !== input.manifest_sha256
  )
    return fail(409, 'verified_backup_required');
  const currentKey = validKey(status.remote_locator),
    current = await store.head(currentKey),
    currentSHA = current?.customMetadata?.sha256 ?? '';
  if (
    keyID(currentKey) !== id ||
    current?.customMetadata?.backup_id !== id ||
    current.customMetadata.manifest_sha256 !== manifest ||
    !HASH.test(currentSHA)
  )
    fail(409, 'verified_backup_artifact_mismatch');
  // A completed upload is not yet a verified backup. Preserve independent
  // receipt markers so an unverified newer upload cannot displace a good one.
  await store.put(
    `verified/${id}.json`,
    JSON.stringify({ backup_id: id, key: currentKey, manifest_sha256: manifest }),
    { customMetadata: { key: currentKey, backup_id: id, manifest_sha256: manifest, sha256: currentSHA } },
  );
  const { listed, confirmed } = await confirmedSnapshots(store);
  const keep = retainedBackupKeys(confirmed);
  keep.add(currentKey);
  const remove = confirmed.filter((o) => !keep.has(o.key)).map((o) => o.key);
  if (remove.length) {
    await store.delete(remove);
    await store.delete(remove.map((key) => `verified/${keyID(key)}.json`));
  }
  return respond({ deleted: remove.length, retained: listed - remove.length });
}

/** Each route by its action and method. */
const ROUTES: Readonly<Record<string, (call: Call) => Promise<Response>>> = {
  'begin POST': begin,
  'part PUT': part,
  'complete POST': complete,
  'abort POST': abort,
  'object GET': object,
  'object HEAD': object,
  'list GET': list,
  'list-v2 GET': listNative,
  'list-v2-objects GET': listNativeObjects,
  'deletions GET': deletions,
  'prune POST': prune,
};

/** Caller already authenticated the dedicated backup credential. These routes
 * cannot alter the application bucket or send mail. */
export async function handleBackupArtifactAPI(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url),
    action = url.pathname.split('/artifacts/')[1],
    store = bucket(env);
  const route = action === undefined ? undefined : ROUTES[`${action} ${request.method}`];
  if (route === undefined) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return route({ request, env, url, store });
}

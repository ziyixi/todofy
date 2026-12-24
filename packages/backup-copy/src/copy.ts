/**
 * The second copy of an app's newest complete backup (README): from the app's own bucket into its Dropbox namespace,
 * through Storage's BackupObjects binding (storage/README.md "BackupObjects": create-only, at most 32 MiB an object,
 * stat, no delete). The app runs `runCopy` from its own Alarm, never while its backup or a restore runs (`held`), and
 * keeps the state in its object's key-value storage under COPY_KEY, which no backup holds.
 *
 * A copy job copies one backup: every object its manifest names, in the manifest's order, and the manifest last, each
 * under the key it has in the app's bucket, so a copy is complete only once its manifest is there. A step reads the
 * manifest again and copies from where the last one stopped, at most OBJECTS_PER_STEP objects or STEP_BYTES of them
 * (at least one). An object is read from the bucket once when it fits one content-hash block, else twice (its hash,
 * then the stream it creates from), never held whole. A create that finds the key there already (REVISION_CONFLICT)
 * reads its metadata: the same size and content hash is that object copied before; anything else is `copy_conflict`,
 * which ends the job and never overwrites. A step that failed (R2, Storage or the network) is tried again RETRY_MS
 * later from the object it stopped at, whose metadata it reads first, so a create that landed is not sent again; a call
 * Storage does not answer in CALL_MS (limits.ts) is such a failure;
 * MAX_ERRORS in a row end the job with `storage_error`. An object marked `shared` (one more backups name, copied once)
 * that the last complete copy's manifest also named is already there and is skipped without a call. An object may have
 * a `target`, its key in the namespace when that is not its key in the bucket (Mail Hero's object files, which each
 * snapshot holds under its own prefix and the namespace holds once). A source with a `listed` prefix lists that prefix
 * of the namespace once a job, before it copies, when no last complete copy's manifest says what is there (the first
 * copy, a copy after the object lost its state, one whose last copy's backup is gone): a `shared` object the listing
 * holds with its size is skipped, one it holds with another size is `copy_conflict`.
 *
 * A job's first step first checks the newest complete copy is still whole: its manifest is in the namespace, and so
 * are up to CHECK_OBJECTS of the objects it names (spread over its list, from the bucket's manifest while the bucket
 * holds it), each with its size. What is not counts in `missing` (second_copy_missing) until a later check finds none;
 * a check whose call failed changes nothing. After a check that found some gone, that copy's manifest is no word for the
 * `shared` objects any more: the job looks for each (or lists them) and copies again what the namespace lacks.
 *
 * A job that ended failed is tried again from where it stopped FAILED_RETRY_MS later, at most MAX_FAILED_JOBS times
 * for that backup; after that the copy waits for a newer one, unless what failed may pass without one (OUTAGES: Storage
 * or Dropbox was down, refused the app or had no room), which is tried again every OUTAGE_RETRY_MS. A backup whose manifest or object went away while a
 * newer backup exists (its retention deleted it) is left for the newer one. Logs carry prefixes, counts and codes only.
 */
import { limitedBucket } from '@ziyixi/worker-kit/dependency';
import { BLOCK_BYTES, contentHash, contentHashOf } from './content-hash.ts';
import { limitedCopies } from './limits.ts';

/** The state's key in the object's key-value storage. */
export const COPY_KEY = 'second_copy';
/** Every app writes its manifest under this name in its backup's prefix. */
export const MANIFEST = 'manifest.json';
/** Objects a step creates or looks up at most, and the bytes it reads of them (at least one object). */
export const OBJECTS_PER_STEP = 10;
/** A listing page's size (storage.objects.v1 ListObjectsResponse holds at most 100); a step lists OBJECTS_PER_STEP pages. */
export const LIST_PAGE = 100;
export const STEP_BYTES = 32 << 20;
/** BackupObjects' limit on an object. */
export const MAX_OBJECT_BYTES = 32 << 20;
/** A manifest larger than this, or naming more objects, is not copied. */
export const MAX_MANIFEST_BYTES = 8 << 20;
export const MAX_OBJECTS = 10_000;
/** While a job copies, the next step comes this soon; after a failed step, RETRY_MS. */
export const CONTINUE_MS = 1000;
export const RETRY_MS = 60_000;
export const MAX_ERRORS = 3;
export const FAILED_RETRY_MS = 3_600_000;
export const MAX_FAILED_JOBS = 3;
/** After MAX_FAILED_JOBS: an outage is over within hours, and the next backup may be a day away. */
export const OUTAGE_RETRY_MS = 10_800_000;
/** Objects of the newest complete copy a job checks before it copies, its manifest besides. */
export const CHECK_OBJECTS = 3;

/** The BackupObjects entrypoint as a service binding gives it: answers are storage.objects.v1 wire JSON. */
export interface BackupObjects {
  create(key: string, sizeBytes: number, contentHash: string, body: ReadableStream<Uint8Array>): Promise<unknown>;
  stat(key: string): Promise<unknown>;
  /** One page under `prefix`: `{objects: [ObjectMetadata], next_cursor}`, the cursor empty on the last page. */
  list(prefix: string, cursor: string, pageSize: number): Promise<unknown>;
  /** An object's metadata and content, or null when it is absent (pull.ts reads a copy back with it). */
  get?(key: string): Promise<{ metadata: unknown; body: ReadableStream<Uint8Array> } | null>;
}
/** The object's synchronous key-value storage (`ctx.storage.kv`), as much of it as the copy uses. */
export interface CopyKv {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the shape of ctx.storage.kv.get<T>
  get<T = unknown>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}
/** One object of a backup before its manifest. */
export interface SourceObject {
  /** Its key in the app's bucket, and in the namespace unless `target` names another. */
  readonly key: string;
  /** Its key in the namespace when that is not `key`. */
  readonly target?: string;
  /** Its size by the manifest. */
  readonly bytes: number;
  /**
   * Named by more backups than one and copied once: skipped when the last complete copy's manifest named its target
   * too, or, after a listing (`CopySource.listed`), when the namespace holds it.
   */
  readonly shared?: boolean;
}
/** What the app's backups are. */
export interface CopySource {
  /** The app's backup bucket; without it there is nothing to copy. */
  readonly bucket: R2Bucket | undefined;
  /**
   * A complete backup's objects before its manifest, in their order, from the manifest's text, or the code of what is
   * wrong with it (manifest_invalid).
   */
  objects(manifest: string, prefix: string): readonly SourceObject[] | string;
  /** The namespace keys (targets) of the `shared` objects a manifest's text names. */
  shared?(manifest: string): ReadonlySet<string>;
  /**
   * A prefix of the namespace that holds every `shared` object's target: listed once a job when no last complete
   * copy's manifest is there to say which of them are copied already.
   */
  readonly listed?: string;
  /**
   * The root whose `<root><name>/` prefixes are the backups (`backups/`): a new object looks once for the namespace's
   * newest complete copy there and puts it back into an empty bucket (pull.ts). Without it nothing is pulled back.
   */
  readonly pullRoot?: string;
  /**
   * The bucket's pointer to its newest backup (`latest.json`, `{"key": "<prefix>"}`), which the app's restore reads when
   * it names none: a pull writes it after the manifest when the bucket has none.
   */
  readonly pullLatest?: string;
}
/** The app's newest complete backup: its prefix (`backups/<job start>/`) and when it completed (ms). */
export interface Newest {
  readonly prefix: string;
  readonly backup_at: number;
}
/** What an app's backup state says of its last complete backup: its prefix ('' before the first), when it completed. */
export interface LastBackup {
  readonly last_key: string;
  readonly last_backup_at: number | null;
}
/** The newest complete backup an app's backup state names (`CopyDeps.newest`), or null before the first. */
export function newestOf(backup: LastBackup | null | undefined): Newest | null {
  return backup?.last_key && backup.last_backup_at !== null
    ? { prefix: backup.last_key, backup_at: backup.last_backup_at }
    : null;
}
/** A job's listing of the source's `listed` prefix: its next page's cursor, and which `shared` objects it found. */
export interface CopyListing {
  /**
   * The next page's continuation; '' for the first page. A failed call keeps it (Storage's lasts 24 hours); a
   * continuation Storage no longer takes (CURSOR_INVALID), a refusal or a failed job's unfinished listing go back to ''.
   */
  cursor: string;
  done: boolean;
  /** One bit per object of the manifest's list, in hex: the namespace holds that `shared` object with its size. */
  present: string;
  pages: number;
}
export interface CopyJob {
  prefix: string;
  backup_at: number;
  started_at: number;
  next_at: number;
  /** Failed steps in a row. */
  errors: number;
  /** The next entry to copy: the manifest's objects, then the manifest. */
  offset: number;
  /** The object at `offset` may have been created by a step that failed: its metadata is read before a create. */
  stat_first: boolean;
  steps: number;
  created: number;
  existing: number;
  skipped: number;
  bytes: number;
  /** The listing, once the job needed one. */
  listing?: CopyListing;
  /** The newest complete copy was checked (or there was none). */
  checked?: boolean;
}
export interface CopyState {
  /** When the copy first found its binding (ms): a first copy's stale time runs from it. */
  since: number;
  /** The newest complete copy: its backup, when that completed, and when the copy did; its objects (manifest included). */
  copied: { prefix: string; backup_at: number; copied_at: number; objects: number } | null;
  /**
   * The last job that ended failed, while no copy completed after it; `jobs` failed for that backup, `offset` its stop
   * and `listing` its listing, which the next job for that backup goes on from.
   */
  failed: { prefix: string; code: string; at: number; jobs: number; offset: number; listing?: CopyListing } | null;
  job: CopyJob | null;
  /** The last check found this many of a complete copy's files gone from the namespace or changed in size. */
  missing?: { prefix: string; files: number } | null;
}
export interface CopyDeps {
  readonly kv: CopyKv;
  /** The BackupObjects binding; without it the copy is not configured. */
  readonly copies: BackupObjects | undefined;
  readonly source: CopySource;
  /** The newest complete backup, or null before the first. */
  readonly newest: Newest | null;
}

/** Codes only: never a key's content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ second_copy: fields }));
}

/** BackupObjects refusals a job ends with at once; every other rejection is a failed step, tried again. */
const REFUSALS: Readonly<Record<string, string>> = {
  CALLER_NOT_ALLOWED: 'caller_not_allowed',
  QUOTA_EXCEEDED: 'quota_exceeded',
  UPLOAD_TOO_LARGE: 'object_too_large',
  BAD_REQUEST: 'bad_request',
};
/** Codes about Storage, not about the backup: a later try of the same backup may pass. */
const OUTAGES: ReadonlySet<string> = new Set(['storage_error', 'caller_not_allowed', 'quota_exceeded']);
/** Storage's object key (storage.objects.v1 `Key`): relative ASCII, no empty, `.` or `..` segment. */
const KEY = /^[A-Za-z0-9_.-][A-Za-z0-9_./-]{0,1023}$/;
export function validKey(key: string): boolean {
  return KEY.test(key) && key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
/** An answer (ObjectMetadata wire JSON) that holds exactly these bytes. */
function holds(answer: unknown, size: number, hash: string): boolean {
  return isRecord(answer) && answer.size_bytes === size && answer.content_hash === hash;
}

function newState(now: number): CopyState {
  return { since: now, copied: null, failed: null, job: null };
}

/** When a job for the newest backup may start (0: at once), or null when there is none to copy. */
function startAt(state: CopyState, newest: Newest | null): number | null {
  if (newest === null || state.copied?.prefix === newest.prefix) return null;
  const failed = state.failed;
  if (failed?.prefix !== newest.prefix) return 0;
  if (failed.jobs < MAX_FAILED_JOBS) return failed.at + FAILED_RETRY_MS;
  return OUTAGES.has(failed.code) ? failed.at + OUTAGE_RETRY_MS : null;
}

function newJob(state: CopyState, newest: Newest, now: number): CopyJob {
  const failed = state.failed?.prefix === newest.prefix ? state.failed : null;
  const resumed = failed?.offset ?? 0;
  // A failed job's unfinished listing starts again from the first page: the calls that ended it may all have been its
  // continuation's (a page Storage cannot answer fails again when it is asked again).
  return {
    prefix: newest.prefix,
    backup_at: newest.backup_at,
    started_at: now,
    next_at: now + CONTINUE_MS,
    errors: 0,
    offset: resumed,
    stat_first: resumed > 0,
    steps: 0,
    created: 0,
    existing: 0,
    skipped: 0,
    bytes: 0,
    ...(failed?.listing === undefined
      ? {}
      : { listing: { ...failed.listing, cursor: failed.listing.done ? failed.listing.cursor : '' } }),
  };
}

const configured = (deps: Pick<CopyDeps, 'copies' | 'source'>): boolean =>
  deps.copies !== undefined && deps.source.bucket !== undefined;

/**
 * When the copy's own next step is due: Infinity without the binding, while `held` (the backup's or the restore's own
 * steps keep the Alarm coming) and when there is nothing to copy; 0 when a job may start at once. `copyDue` (pull.ts)
 * adds the pull-back's.
 */
export function copyOnlyDue(deps: CopyDeps, held = false): number {
  if (!configured(deps) || held) return Infinity;
  const state = deps.kv.get<CopyState>(COPY_KEY);
  if (!state) return deps.newest === null ? Infinity : 0;
  if (state.job) return state.job.next_at;
  return startAt(state, deps.newest) ?? Infinity;
}

/** 'created', 'existing', or the code of a refusal. */
type Outcome = string;

/** The stream a create sends of bytes already read. */
function streamOf(data: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
  return bytes(new Response(data).body ?? new Blob([]).stream());
}

/** A native body stream, whose chunks are bytes (the Workers types leave its chunk type `any`). */
function bytes(stream: ReadableStream): ReadableStream<Uint8Array> {
  return stream as ReadableStream<Uint8Array>;
}

/** Copies one object (or finds it copied); answers the outcome or a refusal's code. A failed read or call rejects. */
async function copyObject(
  bucket: R2Bucket,
  copies: BackupObjects,
  entry: SourceObject,
  statFirst: boolean,
): Promise<Outcome> {
  const target = entry.target ?? entry.key;
  if (!validKey(entry.key) || !validKey(target)) return 'key_invalid';
  if (entry.bytes > MAX_OBJECT_BYTES) return 'object_too_large';
  const object = await bucket.get(entry.key);
  if (object === null) return 'part_missing';
  if (object.size !== entry.bytes) {
    await object.body.cancel();
    return 'part_mismatch';
  }
  let hash: string;
  let body: () => Promise<ReadableStream<Uint8Array>>;
  if (object.size <= BLOCK_BYTES) {
    const data = new Uint8Array(await object.arrayBuffer());
    hash = await contentHashOf(data);
    body = () => Promise.resolve(streamOf(data));
  } else {
    hash = await contentHash(bytes(object.body));
    body = async () => {
      const again = await bucket.get(entry.key, { onlyIf: { etagMatches: object.etag } });
      if (again === null || !('body' in again)) throw new Error('source_changed');
      return bytes(again.body);
    };
  }
  const found = async (): Promise<Outcome | null> => {
    const answer = await copies.stat(target);
    if (answer === null) return null;
    return holds(answer, object.size, hash) ? 'existing' : 'copy_conflict';
  };
  if (statFirst) {
    const outcome = await found();
    if (outcome !== null) return outcome;
  }
  try {
    const created = await copies.create(target, object.size, hash, await body());
    if (!holds(created, object.size, hash)) throw new Error('create_unconfirmed');
    return 'created';
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    if (reason === 'REVISION_CONFLICT') {
      const outcome = await found();
      if (outcome !== null) return outcome;
    }
    const refusal = REFUSALS[reason];
    if (refusal !== undefined) return refusal;
    throw error;
  }
}

/** The `shared` targets the manifest of the last complete copy named; null when it is gone from the bucket. */
async function sharedBefore(source: CopySource, bucket: R2Bucket, prefix: string): Promise<ReadonlySet<string> | null> {
  if (!source.shared) return null;
  const object = await bucket.get(prefix + MANIFEST);
  if (object === null) return null;
  if (object.size > MAX_MANIFEST_BYTES) {
    await object.body.cancel();
    return null;
  }
  return source.shared(await object.text());
}

/** At most CHECK_OBJECTS entries, spread over the list: its first, its last and between. */
function spread(list: readonly SourceObject[]): SourceObject[] {
  const picks = new Set(
    Array.from({ length: CHECK_OBJECTS }, (_, at) => Math.round((at * (list.length - 1)) / (CHECK_OBJECTS - 1))),
  );
  return list.filter((_, at) => picks.has(at));
}

/** How many of a complete copy's checked files (its manifest, spread objects) the namespace lacks with their size. */
async function missingFiles(prefix: string, copies: BackupObjects, source: CopySource, bucket: R2Bucket) {
  const manifestKey = prefix + MANIFEST;
  const checks: { key: string; bytes: number | null }[] = [];
  const manifest = await bucket.get(manifestKey);
  if (manifest !== null && manifest.size <= MAX_MANIFEST_BYTES) {
    checks.push({ key: manifestKey, bytes: manifest.size });
    const listed = source.objects(await manifest.text(), prefix);
    if (typeof listed !== 'string')
      for (const entry of spread(listed)) checks.push({ key: entry.target ?? entry.key, bytes: entry.bytes });
  } else {
    await manifest?.body.cancel();
    checks.push({ key: manifestKey, bytes: null });
  }
  let missing = 0;
  for (const check of checks) {
    const answer = await copies.stat(check.key);
    if (answer === null || (check.bytes !== null && !(isRecord(answer) && answer.size_bytes === check.bytes)))
      missing += 1;
  }
  return missing;
}

/** Checks the newest complete copy once a job (missingFiles) and records what it found; a failed call changes nothing. */
async function checkCopied(state: CopyState, copies: BackupObjects, source: CopySource, bucket: R2Bucket) {
  if (state.copied === null) return;
  const prefix = state.copied.prefix;
  let files: number;
  try {
    files = await missingFiles(prefix, copies, source, bucket);
  } catch {
    return;
  }
  if (files > 0) log({ missing: files, prefix });
  state.missing = files > 0 ? { prefix, files } : null;
}

/** The bits of a listing's `present`, for `count` objects. */
function bitsOf(present: string, count: number): Uint8Array {
  const bits = new Uint8Array(Math.ceil(count / 8));
  for (let at = 0; at < bits.length && 2 * at + 2 <= present.length; at++)
    bits[at] = parseInt(present.slice(2 * at, 2 * at + 2), 16) || 0;
  return bits;
}
const hasBit = (bits: Uint8Array, index: number): boolean => ((bits[index >> 3] ?? 0) & (1 << (index & 7))) !== 0;
const hexOf = (bits: Uint8Array): string => Array.from(bits, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** A page an answer of `list` is: its objects' keys and sizes, and the next cursor; null when it is not one. */
function pageOf(answer: unknown): { objects: { key: string; size: number }[]; next: string } | null {
  if (!isRecord(answer) || !Array.isArray(answer.objects) || typeof answer.next_cursor !== 'string') return null;
  const objects: { key: string; size: number }[] = [];
  for (const object of answer.objects as unknown[]) {
    if (!isRecord(object) || typeof object.key !== 'string' || !Number.isSafeInteger(object.size_bytes)) return null;
    objects.push({ key: object.key, size: object.size_bytes as number });
  }
  return { objects, next: answer.next_cursor };
}

/** A listing step failed (Storage, the network, or an answer that is no page): it created nothing. */
class ListingFailed extends Error {
  override readonly name = 'ListingFailed';
}

/**
 * Lists the source's `listed` prefix on from the job's cursor, at most OBJECTS_PER_STEP pages: answers 'more' while
 * pages remain, 'listed' once the last page is read, `copy_conflict` for a `shared` object the namespace holds with
 * another size, or the code of a refusal. Any other failed call rejects with ListingFailed and keeps the cursor of the
 * last page read: Storage's continuation lasts 24 hours, so the step tried again RETRY_MS later goes on from that page.
 * Only a continuation Storage no longer takes (CURSOR_INVALID: expired, or one Dropbox reset) lists again from the
 * first page.
 */
async function listStep(
  job: CopyJob,
  listed: readonly SourceObject[],
  copies: BackupObjects,
  prefix: string,
): Promise<string> {
  const listing: CopyListing = job.listing ?? { cursor: '', done: false, present: '', pages: 0 };
  job.listing = listing;
  const index = new Map<string, number>();
  listed.forEach((entry, at) => {
    if (entry.shared === true) index.set(entry.target ?? entry.key, at);
  });
  const bits = bitsOf(listing.present, listed.length);
  for (let calls = 0; calls < OBJECTS_PER_STEP && !listing.done; calls++) {
    let page: ReturnType<typeof pageOf>;
    try {
      page = pageOf(await copies.list(prefix, listing.cursor, LIST_PAGE));
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      const refusal = REFUSALS[reason];
      if (refusal !== undefined) {
        listing.cursor = '';
        return refusal;
      }
      if (reason === 'CURSOR_INVALID') listing.cursor = '';
      throw new ListingFailed('list_failed');
    }
    if (page === null) throw new ListingFailed('list_invalid');
    for (const object of page.objects) {
      const at = index.get(object.key);
      if (at === undefined) continue;
      if (object.size !== listed[at]?.bytes) return 'copy_conflict';
      bits[at >> 3] = (bits[at >> 3] ?? 0) | (1 << (at & 7));
    }
    listing.present = hexOf(bits);
    listing.pages += 1;
    listing.cursor = page.next;
    listing.done = page.next === '';
  }
  return listing.done ? 'listed' : 'more';
}

/** One step's copies: 'more' to come, 'done', or the code the job ends with. */
async function copyStep(
  state: CopyState,
  job: CopyJob,
  deps: CopyDeps & { copies: BackupObjects },
  bucket: R2Bucket,
): Promise<string> {
  if (job.checked !== true) {
    job.checked = true;
    await checkCopied(state, deps.copies, deps.source, bucket);
  }
  const manifestKey = job.prefix + MANIFEST;
  const manifest = await bucket.get(manifestKey);
  if (manifest === null) return 'manifest_missing';
  if (manifest.size > MAX_MANIFEST_BYTES) {
    await manifest.body.cancel();
    return 'manifest_invalid';
  }
  const listed = deps.source.objects(await manifest.text(), job.prefix);
  if (typeof listed === 'string') return listed;
  if (listed.length > MAX_OBJECTS) return 'too_many_objects';
  const plan: readonly SourceObject[] = [...listed, { key: manifestKey, bytes: manifest.size }];
  const sharedAhead = listed.some((entry, at) => at >= job.offset && entry.shared === true);
  // What the namespace holds already: the job's listing once it made one, else the last complete copy's manifest.
  const listing = job.listing?.done === true ? bitsOf(job.listing.present, listed.length) : null;
  const damaged = state.copied !== null && state.missing?.prefix === state.copied.prefix;
  const before =
    listing === null && state.copied !== null && !damaged && sharedAhead
      ? await sharedBefore(deps.source, bucket, state.copied.prefix)
      : null;
  if (listing === null && before === null && sharedAhead && deps.source.listed !== undefined) {
    // This step lists; the copies start in the next.
    const outcome = await listStep(job, listed, deps.copies, deps.source.listed);
    return outcome === 'listed' ? 'more' : outcome;
  }
  const copiedBefore = (entry: SourceObject, at: number): boolean =>
    listing !== null ? hasBit(listing, at) : before?.has(entry.target ?? entry.key) === true;
  return copyPlanned({ job, plan, copiedBefore, lookFirst: damaged, bucket, copies: deps.copies });
}

/** Copies the plan's objects from the job's offset, up to one step's calls and bytes: 'more', 'done' or a failure code. */
async function copyPlanned(step: {
  readonly job: CopyJob;
  readonly plan: readonly SourceObject[];
  readonly copiedBefore: (entry: SourceObject, at: number) => boolean;
  /** Most `shared` objects are there but none is known to be: their metadata is read before a create. */
  readonly lookFirst: boolean;
  readonly bucket: R2Bucket;
  readonly copies: BackupObjects;
}): Promise<string> {
  const { job, plan, copiedBefore, lookFirst, bucket, copies } = step;
  let calls = 0;
  let bytes = 0;
  for (let entry = plan[job.offset]; entry !== undefined; entry = plan[job.offset]) {
    if (entry.shared === true && copiedBefore(entry, job.offset)) {
      job.skipped += 1;
      job.offset += 1;
      continue;
    }
    if (calls >= OBJECTS_PER_STEP || (calls > 0 && bytes + entry.bytes > STEP_BYTES)) return 'more';
    calls += 1;
    bytes += entry.bytes;
    const statFirst = job.stat_first || (lookFirst && entry.shared === true);
    const outcome = await copyObject(bucket, copies, entry, statFirst);
    if (outcome === 'created') job.created += 1;
    else if (outcome === 'existing') job.existing += 1;
    else return outcome;
    job.bytes += entry.bytes;
    job.stat_first = false;
    job.offset += 1;
  }
  return 'done';
}

/** Records the job's end: copied when `code` is 'done', dropped for a newer backup, or failed with `code`. The caller
 * clears `state.job` (in its own body, so the type checker sees the slot change). */
function end(state: CopyState, job: CopyJob, code: string, newest: Newest | null, now: number): void {
  const counts = {
    steps: job.steps,
    created: job.created,
    existing: job.existing,
    skipped: job.skipped,
    bytes: job.bytes,
    ...(job.listing === undefined ? {} : { listed_pages: job.listing.pages }),
  };
  if (code === 'done') {
    state.copied = { prefix: job.prefix, backup_at: job.backup_at, copied_at: now, objects: job.offset };
    state.failed = null;
    log({ copied: job.prefix, ...counts });
    return;
  }
  if ((code === 'manifest_missing' || code === 'part_missing') && newest !== null && newest.prefix !== job.prefix) {
    // The backup's retention deleted it for a newer one: that one is copied instead.
    log({ superseded: job.prefix, ...counts });
    return;
  }
  const jobs = state.failed?.prefix === job.prefix ? state.failed.jobs + 1 : 1;
  state.failed = {
    prefix: job.prefix,
    code,
    at: now,
    jobs,
    offset: job.offset,
    ...(job.listing === undefined ? {} : { listing: job.listing }),
  };
  log({ failed: code, prefix: job.prefix, jobs, ...counts });
}

/**
 * Runs the copy's own step due at `now`, if any, and answers when the next one is due (copyOnlyDue). With nothing
 * copying, a newer complete backup starts a job, whose first step comes CONTINUE_MS later; so does one waiting when a job
 * ends. `held` takes no step and starts none. `runCopy` (pull.ts) runs the pull-back's step first.
 */
/**
 * Counts a failed step and schedules its retry; true when the job ended for too many errors (the caller then clears
 * `state.job`, so the type checker sees the slot change).
 */
function stepFailed(state: CopyState, job: CopyJob, error: unknown, newest: Newest | null, now: number): boolean {
  job.errors += 1;
  // A failed listing created nothing; any other failed step may have created the object it stopped at.
  if (!(error instanceof ListingFailed)) job.stat_first = true;
  job.next_at = now + RETRY_MS;
  log({ error: error instanceof Error ? error.name : 'unknown', prefix: job.prefix, errors: job.errors });
  if (job.errors < MAX_ERRORS) return false;
  end(state, job, 'storage_error', newest, now);
  return true;
}

/**
 * The copy's state, stored the first time an invocation finds the binding and the bucket (its `since`, which
 * second_copy_stale counts from while there is no copy); null without them.
 */
export function foundCopy(deps: CopyDeps, now: number): CopyState | null {
  if (deps.copies === undefined || deps.source.bucket === undefined) return null;
  const stored = deps.kv.get<CopyState>(COPY_KEY);
  if (stored) return stored;
  const state = newState(now);
  deps.kv.put(COPY_KEY, state);
  return state;
}

export async function runCopyOnly(deps: CopyDeps, now: number, held = false): Promise<number> {
  const { kv, copies, source, newest } = deps;
  const bucket = source.bucket;
  const state = foundCopy(deps, now);
  if (copies === undefined || bucket === undefined || state === null) return Infinity;
  if (held) return Infinity;
  if (!state.job) {
    const at = startAt(state, newest);
    if (at === null || at > now || newest === null) return at ?? Infinity;
    state.job = newJob(state, newest, now);
    kv.put(COPY_KEY, state);
    return state.job.next_at;
  }
  const job = state.job;
  if (job.next_at > now) return job.next_at;
  job.steps += 1;
  try {
    const outcome = await copyStep(state, job, { ...deps, copies: limitedCopies(copies) }, limitedBucket(bucket));
    job.errors = 0;
    if (outcome === 'more') job.next_at = now + CONTINUE_MS;
    else {
      end(state, job, outcome, newest, now);
      state.job = null;
    }
  } catch (error) {
    // R2, Storage or the network failed (or a bug): the step runs again from this object, its metadata read first
    // (a listing step: from the page it stopped at).
    if (stepFailed(state, job, error, newest, now)) state.job = null;
  }
  // A newer backup waiting (one completed meanwhile, or this one was left for it) starts its job at once.
  if (!state.job && newest !== null && startAt(state, newest) === 0) state.job = newJob(state, newest, now);
  kv.put(COPY_KEY, state);
  return state.job ? state.job.next_at : (startAt(state, newest) ?? Infinity);
}

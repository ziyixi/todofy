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
 * later from the object it stopped at, whose metadata it reads first, so a create that landed is not sent again;
 * MAX_ERRORS in a row end the job with `storage_error`. An object marked `shared` (one more backups name, copied once)
 * that the last complete copy's manifest also named is already there and is skipped without a call.
 *
 * A job that ended failed is tried again from where it stopped FAILED_RETRY_MS later, at most MAX_FAILED_JOBS times
 * for that backup; after that the copy waits for a newer one. A backup whose manifest or object went away while a
 * newer backup exists (its retention deleted it) is left for the newer one. Logs carry prefixes, counts and codes only.
 */
import { BLOCK_BYTES, contentHash, contentHashOf } from './content-hash.ts';

/** The state's key in the object's key-value storage. */
export const COPY_KEY = 'second_copy';
/** Every app writes its manifest under this name in its backup's prefix. */
export const MANIFEST = 'manifest.json';
/** Objects a step creates or looks up at most, and the bytes it reads of them (at least one object). */
export const OBJECTS_PER_STEP = 10;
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

/** The BackupObjects entrypoint as a service binding gives it: answers are storage.objects.v1 wire JSON. */
export interface BackupObjects {
  create(key: string, sizeBytes: number, contentHash: string, body: ReadableStream<Uint8Array>): Promise<unknown>;
  stat(key: string): Promise<unknown>;
}
/** The object's synchronous key-value storage (`ctx.storage.kv`), as much of it as the copy uses. */
export interface CopyKv {
  get<T = unknown>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}
/** One object of a backup before its manifest. */
export interface SourceObject {
  /** Its key in the app's bucket, which is also its key in the namespace. */
  readonly key: string;
  /** Its size by the manifest. */
  readonly bytes: number;
  /** Named by more backups than one and copied once: skipped when the last complete copy's manifest named it too. */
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
  /** The keys of the `shared` objects a manifest's text names. */
  shared?(manifest: string): ReadonlySet<string>;
}
/** The app's newest complete backup: its prefix (`backups/<job start>/`) and when it completed (ms). */
export interface Newest {
  readonly prefix: string;
  readonly backup_at: number;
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
}
export interface CopyState {
  /** When the copy first found its binding (ms): a first copy's stale time runs from it. */
  since: number;
  /** The newest complete copy: its backup, when that completed, and when the copy did; its objects (manifest included). */
  copied: { prefix: string; backup_at: number; copied_at: number; objects: number } | null;
  /** The last job that ended failed, while no copy completed after it; `jobs` failed for that backup, `offset` its stop. */
  failed: { prefix: string; code: string; at: number; jobs: number; offset: number } | null;
  job: CopyJob | null;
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
  return failed.jobs >= MAX_FAILED_JOBS ? null : failed.at + FAILED_RETRY_MS;
}

function newJob(state: CopyState, newest: Newest, now: number): CopyJob {
  const resumed = state.failed?.prefix === newest.prefix ? state.failed.offset : 0;
  return {
    prefix: newest.prefix, backup_at: newest.backup_at, started_at: now, next_at: now + CONTINUE_MS, errors: 0,
    offset: resumed, stat_first: resumed > 0, steps: 0, created: 0, existing: 0, skipped: 0, bytes: 0,
  };
}

const configured = (deps: Pick<CopyDeps, 'copies' | 'source'>): boolean => deps.copies !== undefined && deps.source.bucket !== undefined;

/**
 * When the copy's next step is due: Infinity without the binding, while `held` (the backup's or the restore's own
 * steps keep the Alarm coming) and when there is nothing to copy; 0 when a job may start at once.
 */
export function copyDue(deps: CopyDeps, held = false): number {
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
  return new Response(data).body ?? new Blob([]).stream();
}

/** Copies one object (or finds it copied); answers the outcome or a refusal's code. A failed read or call rejects. */
async function copyObject(bucket: R2Bucket, copies: BackupObjects, entry: SourceObject, statFirst: boolean): Promise<Outcome> {
  if (!validKey(entry.key)) return 'key_invalid';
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
    hash = await contentHash(object.body);
    body = async () => {
      const again = await bucket.get(entry.key, { onlyIf: { etagMatches: object.etag } });
      if (again === null || !('body' in again)) throw new Error('source_changed');
      return again.body;
    };
  }
  const found = async (): Promise<Outcome | null> => {
    const answer = await copies.stat(entry.key);
    if (answer === null) return null;
    return holds(answer, object.size, hash) ? 'existing' : 'copy_conflict';
  };
  if (statFirst) {
    const outcome = await found();
    if (outcome !== null) return outcome;
  }
  try {
    const created = await copies.create(entry.key, object.size, hash, await body());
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

/** The `shared` keys the manifest of the last complete copy named; none when it is gone from the bucket. */
async function sharedBefore(source: CopySource, bucket: R2Bucket, prefix: string): Promise<ReadonlySet<string>> {
  if (!source.shared) return new Set();
  const object = await bucket.get(prefix + MANIFEST);
  if (object === null) return new Set();
  if (object.size > MAX_MANIFEST_BYTES) {
    await object.body.cancel();
    return new Set();
  }
  return source.shared(await object.text());
}

/** One step's copies: 'more' to come, 'done', or the code the job ends with. */
async function copyStep(state: CopyState, job: CopyJob, deps: CopyDeps & { copies: BackupObjects }, bucket: R2Bucket): Promise<string> {
  const manifestKey = job.prefix + MANIFEST;
  const manifest = await bucket.get(manifestKey);
  if (manifest === null) return 'manifest_missing';
  if (manifest.size > MAX_MANIFEST_BYTES) {
    await manifest.body.cancel();
    return 'manifest_invalid';
  }
  const listed = deps.source.objects(await manifest.text(), job.prefix);
  if (typeof listed === 'string') return listed;
  if (listed.length >= MAX_OBJECTS) return 'too_many_objects';
  const plan: readonly SourceObject[] = [...listed, { key: manifestKey, bytes: manifest.size }];
  const shared = state.copied && listed.some((entry) => entry.shared === true)
    ? await sharedBefore(deps.source, bucket, state.copied.prefix) : new Set<string>();
  let calls = 0;
  let bytes = 0;
  for (let entry = plan[job.offset]; entry !== undefined; entry = plan[job.offset]) {
    if (entry.shared === true && shared.has(entry.key)) {
      job.skipped += 1;
      job.offset += 1;
      continue;
    }
    if (calls >= OBJECTS_PER_STEP || (calls > 0 && bytes + entry.bytes > STEP_BYTES)) return 'more';
    calls += 1;
    bytes += entry.bytes;
    const outcome = await copyObject(bucket, deps.copies, entry, job.stat_first);
    if (outcome === 'created') job.created += 1;
    else if (outcome === 'existing') job.existing += 1;
    else return outcome;
    job.bytes += entry.bytes;
    job.stat_first = false;
    job.offset += 1;
  }
  return 'done';
}

/** Ends the job: copied when `code` is 'done', dropped for a newer backup, or failed with `code`. */
function end(state: CopyState, job: CopyJob, code: string, newest: Newest | null, now: number): void {
  state.job = null;
  const counts = { steps: job.steps, created: job.created, existing: job.existing, skipped: job.skipped, bytes: job.bytes };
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
  state.failed = { prefix: job.prefix, code, at: now, jobs, offset: job.offset };
  log({ failed: code, prefix: job.prefix, jobs, ...counts });
}

/**
 * Runs the copy's step due at `now`, if any, and answers when the next one is due (copyDue). With nothing copying, a
 * newer complete backup starts a job, whose first step comes CONTINUE_MS later; so does one waiting when a job ends.
 * `held` takes no step and starts none.
 */
export async function runCopy(deps: CopyDeps, now: number, held = false): Promise<number> {
  const { kv, copies, source, newest } = deps;
  const bucket = source.bucket;
  if (copies === undefined || bucket === undefined) return Infinity;
  const stored = kv.get<CopyState>(COPY_KEY);
  const state = stored ?? newState(now);
  if (!stored) kv.put(COPY_KEY, state);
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
    const outcome = await copyStep(state, job, { ...deps, copies }, bucket);
    job.errors = 0;
    if (outcome === 'more') job.next_at = now + CONTINUE_MS;
    else end(state, job, outcome, newest, now);
  } catch (error) {
    // R2, Storage or the network failed (or a bug): the step runs again from this object, its metadata read first.
    job.errors += 1;
    job.stat_first = true;
    job.next_at = now + RETRY_MS;
    log({ error: error instanceof Error ? error.name : 'unknown', prefix: job.prefix, errors: job.errors });
    if (job.errors >= MAX_ERRORS) end(state, job, 'storage_error', newest, now);
  }
  // A newer backup waiting (one completed meanwhile, or this one was left for it) starts its job at once.
  if (!state.job && newest !== null && startAt(state, newest) === 0) state.job = newJob(state, newest, now);
  kv.put(COPY_KEY, state);
  return state.job ? state.job.next_at : startAt(state, newest) ?? Infinity;
}

/**
 * Pull-back (README "Pull-back"): on a new account an app's backup bucket is empty while its Dropbox namespace still
 * holds the copies of its backups. Once, before its first copy job, an object whose source names a `pullRoot` looks
 * for the namespace's newest complete copy under that root (the greatest prefix `<root><name>/` holding a manifest); when
 * the bucket lacks that copy's manifest, it puts the copy back into the bucket under the same keys, the manifest last,
 * so the app's own restore, which reads the bucket, finds it as it would have on the old account; with a `pullLatest`
 * key it also points the bucket's latest.json at the copy when the bucket has none, for a restore that names no backup.
 * The restore itself is the app's own: some start it by themselves (backup-kit's storeHost), the others for the owner.
 *
 * On an account that has its buckets the newest copy is a backup the bucket still holds (a copy is always of the newest
 * complete backup, and the bucket keeps several): the check lists the namespace's root once, reads one manifest's
 * metadata and ends `present`. The copy direction waits until the namespace is listed, so a copy this new object makes
 * meanwhile cannot become the newest one it finds.
 *
 * Storage that cannot serve the namespace yet (WAITS: on a new account it has no Dropbox connection until its own
 * restore is done) never ends the check or a pull: the next step comes SOON_RETRY_MS later, one small call, and after the
 * object's first day FAILED_RETRY_MS later, however often. The app's status reports what it waits for (`pullWaits`,
 * status.ts). Backups made meanwhile change nothing: a pull writes only what the bucket lacks, under the copy's own
 * prefix, and never over latest.json.
 *
 * A pull reads each object through BackupObjects `get`, checks its size against the manifest and its Dropbox content
 * hash against Storage's metadata, and writes it only where the bucket lacks it (an object already there with the
 * manifest's size counts as pulled). Steps take at most OBJECTS_PER_STEP objects or STEP_BYTES, a failed one is tried
 * again RETRY_MS later from its object, MAX_ERRORS in a row wait as above; a pull that found the copy itself wrong starts
 * again from where it stopped FAILED_RETRY_MS later, at most MAX_FAILED_JOBS times, and then takes the copy before it: an
 * older backup is better than none. Logs carry prefixes, counts and codes only.
 */
import { contentHashOf } from './content-hash.ts';
import { within } from '@ziyixi/worker-kit/dependency';
import {
  CONTINUE_MS,
  copyOnlyDue,
  FAILED_RETRY_MS,
  foundCopy,
  LIST_PAGE,
  MANIFEST,
  MAX_ERRORS,
  MAX_FAILED_JOBS,
  MAX_MANIFEST_BYTES,
  MAX_OBJECT_BYTES,
  MAX_OBJECTS,
  OBJECTS_PER_STEP,
  RETRY_MS,
  runCopyOnly,
  STEP_BYTES,
  validKey,
  type BackupObjects,
  type CopyDeps,
  type SourceObject,
} from './copy.ts';
import { CALL_MS, limitedBucket, limitedCopies } from './limits.ts';

/** The state's key in the object's key-value storage, beside COPY_KEY. */
export const PULL_KEY = 'second_copy_pull';

/** On an object's first day somebody is setting its account up and waits for the data: it asks again this soon. */
export const SOON_RETRY_MS = 300_000;
const FIRST_DAY_MS = 86_400_000;
/** So many copies before the newest one are remembered; Storage keeps about seven in all. */
const OLDER_COPIES = 6;

/** BackupObjects `get`: an object's metadata (ObjectMetadata wire JSON) and content, or null when it is absent. */
export type PullGet = NonNullable<BackupObjects['get']>;

export interface PullState {
  /** listing: looking for the newest copy; pulling: putting it back; failed: waiting to try again; done. */
  phase: 'listing' | 'pulling' | 'failed' | 'done';
  started_at: number;
  next_at: number;
  /** Failed steps in a row. */
  errors: number;
  /** The listing's next page ('' first) and pages read. */
  cursor: string;
  pages: number;
  /** The newest complete copy's prefix, once the listing found one. */
  prefix: string | null;
  /** The complete copies before it, the newest first, for when it turns out damaged. */
  older?: string[];
  /** The next entry to pull: the manifest's objects, then the manifest. */
  offset: number;
  created: number;
  existing: number;
  bytes: number;
  /** Pulls that ended failed; one that waits for Storage (WAITS) does not count. */
  jobs: number;
  /** none (no copy), present (the bucket has it), pulled, or the code the check or pull ended with or waits for. */
  outcome: string | null;
  ended_at: number | null;
}

/** Refusals no retry a minute later changes: the check or pull ends, or waits (WAITS), at once. */
const REFUSALS: Readonly<Record<string, string>> = {
  CALLER_NOT_ALLOWED: 'caller_not_allowed',
  BAD_REQUEST: 'bad_request',
  NOT_CONFIGURED: 'storage_not_connected',
  RESTORE_RUNNING: 'storage_restoring',
};

/**
 * The codes that say Storage (or the bucket) cannot serve yet, nothing about the copy: refused, not connected, restoring,
 * or MAX_ERRORS failed steps in a row. The check or pull tries again later until they pass.
 */
const WAITS: ReadonlySet<string> = new Set([
  'caller_not_allowed',
  'storage_not_connected',
  'storage_restoring',
  'list_failed',
  'storage_error',
]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ second_copy: fields }));
}

/**
 * The source's root and the binding's `get`, when this object pulls back at all. `get` is called as the binding's own
 * method: a service binding's stub answers every property, `bind` and `call` too, as a remote method.
 */
function pullOf(deps: CopyDeps): { root: string; get: PullGet; bucket: R2Bucket } | null {
  const root = deps.source.pullRoot;
  const copies = deps.copies as (BackupObjects & { get: PullGet }) | undefined;
  if (
    root === undefined ||
    copies === undefined ||
    typeof copies.get !== 'function' ||
    deps.source.bucket === undefined
  )
    return null;
  return { root, get: (key) => limitedCopies(copies).get(key), bucket: limitedBucket(deps.source.bucket) };
}

function newState(now: number): PullState {
  return {
    phase: 'listing',
    started_at: now,
    next_at: now,
    errors: 0,
    cursor: '',
    pages: 0,
    prefix: null,
    offset: 0,
    created: 0,
    existing: 0,
    bytes: 0,
    jobs: 0,
    outcome: null,
    ended_at: null,
  };
}

/** Whether the copy direction waits for the check: while it has not listed the namespace yet. */
export function pullHolds(deps: CopyDeps): boolean {
  if (pullOf(deps) === null) return false;
  const state = deps.kv.get<PullState>(PULL_KEY);
  return state === undefined || state.phase === 'listing';
}

/** When the check's or pull's next step is due (0: at once); Infinity once done, or without a root. */
export function pullDue(deps: CopyDeps): number {
  if (pullOf(deps) === null) return Infinity;
  const state = deps.kv.get<PullState>(PULL_KEY);
  if (state === undefined) return 0;
  return state.phase === 'done' ? Infinity : state.next_at;
}

/** The code of what the check or pull waits for (WAITS); null when it waits for nothing, is done or was never due. */
export function pullWaits(deps: CopyDeps): string | null {
  if (pullOf(deps) === null) return null;
  const state = deps.kv.get<PullState>(PULL_KEY);
  if (state === undefined || state.phase === 'done' || state.outcome === null) return null;
  return WAITS.has(state.outcome) ? state.outcome : null;
}

/** A complete copy's prefix a listed key names: `<root><name>/manifest.json`. */
function manifestPrefix(root: string, key: string): string | null {
  if (!key.startsWith(root) || !key.endsWith('/' + MANIFEST)) return null;
  const name = key.slice(root.length, -('/' + MANIFEST).length);
  return name === '' || name.includes('/') ? null : root + name + '/';
}

/** Takes a complete copy the listing names: the newest one is pulled, and the ones before it are remembered. */
function found(state: PullState, prefix: string): void {
  const known = [prefix, ...(state.prefix === null ? [] : [state.prefix]), ...(state.older ?? [])];
  const [newest = null, ...older] = [...new Set(known)].sort().reverse();
  state.prefix = newest;
  state.older = older.slice(0, OLDER_COPIES);
}

class StepFailed extends Error {
  override readonly name = 'StepFailed';
}

/** One listing step: 'more', 'listed', or a refusal's code. */
async function listStep(state: PullState, copies: BackupObjects, root: string): Promise<string> {
  // A listing from its first page (again, after a failed step or a lost cursor) starts its findings over.
  if (state.cursor === '') {
    state.pages = 0;
    state.prefix = null;
    state.older = [];
  }
  for (let calls = 0; calls < OBJECTS_PER_STEP; calls++) {
    let answer: unknown;
    try {
      answer = await copies.list(root, state.cursor, LIST_PAGE);
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      const refusal = REFUSALS[reason];
      if (refusal !== undefined) return refusal;
      if (reason === 'CURSOR_INVALID') state.cursor = '';
      throw new StepFailed('list_failed');
    }
    if (!isRecord(answer) || !Array.isArray(answer.objects) || typeof answer.next_cursor !== 'string')
      throw new StepFailed('list_invalid');
    for (const object of answer.objects as unknown[]) {
      if (!isRecord(object) || typeof object.key !== 'string') throw new StepFailed('list_invalid');
      const prefix = manifestPrefix(root, object.key);
      if (prefix !== null) found(state, prefix);
    }
    state.pages += 1;
    state.cursor = answer.next_cursor;
    if (state.cursor === '') return 'listed';
  }
  return 'more';
}

/**
 * Reads one object of the copy whole: its bytes once its size (the manifest's, or for the manifest itself at most
 * MAX_MANIFEST_BYTES) and its content hash match, else a code.
 */
async function fetchObject(get: PullGet, key: string, bytes: number | null): Promise<Uint8Array<ArrayBuffer> | string> {
  let answer: Awaited<ReturnType<PullGet>>;
  try {
    answer = await get(key);
  } catch (error) {
    const refusal = REFUSALS[error instanceof Error ? error.message : ''];
    if (refusal !== undefined) return refusal;
    throw error;
  }
  if (answer === null) return 'part_missing';
  const metadata = answer.metadata;
  const size = isRecord(metadata) ? metadata.size_bytes : null;
  const fits =
    bytes === null
      ? typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= MAX_MANIFEST_BYTES
      : size === bytes;
  if (!isRecord(metadata) || !fits || typeof metadata.content_hash !== 'string') {
    await answer.body.cancel();
    return bytes === null ? 'manifest_invalid' : 'part_mismatch';
  }
  const data = new Uint8Array(await within('Storage', CALL_MS, new Response(answer.body).arrayBuffer()));
  if (data.byteLength !== size || (await contentHashOf(data)) !== metadata.content_hash)
    return bytes === null ? 'manifest_invalid' : 'part_mismatch';
  return data;
}

/** Puts one object unless the bucket holds it already: 'created', 'existing' or the code the pull ends with. */
async function pullObject(
  bucket: R2Bucket,
  entry: SourceObject,
  read: { readonly get: PullGet; readonly manifestKey: string; readonly manifest: Uint8Array },
): Promise<string> {
  const there = await bucket.head(entry.key);
  if (there !== null) return there.size === entry.bytes ? 'existing' : 'copy_conflict';
  const data =
    entry.key === read.manifestKey
      ? read.manifest
      : await fetchObject(read.get, entry.target ?? entry.key, entry.bytes);
  if (typeof data === 'string') return data;
  await bucket.put(entry.key, data);
  return 'created';
}

/**
 * Starts the pull over when what it had put back is gone: a backup the app made between two steps deletes, by its
 * retention, every older prefix that has no manifest yet.
 */
async function checkPulled(state: PullState, bucket: R2Bucket, plan: readonly SourceObject[]): Promise<void> {
  const first = plan[0];
  if (state.offset > 0 && first !== undefined && (await bucket.head(first.key)) === null) state.offset = 0;
}

/** One pulling step: 'more', 'done', or the code the pull ends with. */
async function pullStep(state: PullState, deps: CopyDeps, get: PullGet, bucket: R2Bucket): Promise<string> {
  const prefix = state.prefix ?? '';
  const manifestKey = prefix + MANIFEST;
  const manifest = await fetchObject(get, manifestKey, null);
  if (typeof manifest === 'string') return manifest === 'part_missing' ? 'manifest_missing' : manifest;
  const text = new TextDecoder().decode(manifest);
  const listed = deps.source.objects(text, prefix);
  if (typeof listed === 'string') return listed;
  if (listed.length > MAX_OBJECTS) return 'too_many_objects';
  const plan: readonly SourceObject[] = [...listed, { key: manifestKey, bytes: manifest.byteLength }];
  await checkPulled(state, bucket, plan);
  let calls = 0;
  let bytes = 0;
  for (let entry = plan[state.offset]; entry !== undefined; entry = plan[state.offset]) {
    const source = entry.target ?? entry.key;
    if (!validKey(entry.key) || !validKey(source)) return 'key_invalid';
    if (entry.bytes > MAX_OBJECT_BYTES) return 'object_too_large';
    if (calls >= OBJECTS_PER_STEP || (calls > 0 && bytes + entry.bytes > STEP_BYTES)) return 'more';
    calls += 1;
    bytes += entry.bytes;
    const outcome = await pullObject(bucket, entry, { get, manifestKey, manifest });
    if (outcome === 'existing') state.existing += 1;
    else if (outcome === 'created') state.created += 1;
    else return outcome;
    state.bytes += entry.bytes;
    state.offset += 1;
  }
  // After the manifest, as a backup writes it; never over a pointer the bucket has (to a backup made here since).
  const latest = deps.source.pullLatest;
  if (latest !== undefined && (await bucket.head(latest)) === null) {
    await bucket.put(latest, JSON.stringify({ key: prefix }), { httpMetadata: { contentType: 'application/json' } });
  }
  return 'done';
}

/** A step went well and more follow: what the last one waited for has passed. */
function goOn(state: PullState, now: number): void {
  state.outcome = null;
  state.next_at = now + CONTINUE_MS;
}

function end(state: PullState, outcome: string, now: number): void {
  state.outcome = outcome;
  state.ended_at = now;
  const counts = { pages: state.pages, created: state.created, existing: state.existing, bytes: state.bytes };
  if (WAITS.has(outcome)) {
    // The namespace is listed again from its first page; a pull goes on from where it stopped.
    if (state.phase === 'listing') state.cursor = '';
    else state.phase = 'failed';
    state.next_at = now + (now < state.started_at + FIRST_DAY_MS ? SOON_RETRY_MS : FAILED_RETRY_MS);
    log({ pull_waits: outcome, prefix: state.prefix, ...counts });
    return;
  }
  if (state.phase === 'pulling' && outcome !== 'pulled') {
    const [older, ...rest] = state.older ?? [];
    const again = state.jobs + 1 < MAX_FAILED_JOBS;
    log({ pull_failed: outcome, prefix: state.prefix, jobs: state.jobs + 1, ...counts });
    if (again || older !== undefined) {
      state.phase = 'failed';
      state.jobs = again ? state.jobs + 1 : 0;
      state.next_at = now + (again ? FAILED_RETRY_MS : CONTINUE_MS);
      if (!again) Object.assign(state, { prefix: older, older: rest, offset: 0 });
      return;
    }
  }
  state.phase = 'done';
  log({ pull: outcome, prefix: state.prefix, ...counts });
}

/**
 * Takes the check's or pull's step due at `now`, if any; answers whether it took one (the copy then takes none in this
 * invocation) and when the next is due. Without a `pullRoot` or a binding with `get`, nothing.
 */
export async function runPull(deps: CopyDeps, now: number): Promise<{ stepped: boolean; next: number }> {
  const pull = pullOf(deps);
  if (pull === null || deps.copies === undefined) return { stepped: false, next: Infinity };
  const state = deps.kv.get<PullState>(PULL_KEY) ?? newState(now);
  if (state.phase === 'done') return { stepped: false, next: Infinity };
  if (state.next_at > now) {
    deps.kv.put(PULL_KEY, state);
    return { stepped: false, next: state.next_at };
  }
  if (state.phase === 'failed') state.phase = 'pulling';
  try {
    if (state.phase === 'listing') {
      const outcome = await listStep(state, limitedCopies(deps.copies), pull.root);
      if (outcome === 'more') goOn(state, now);
      else if (outcome !== 'listed') end(state, outcome, now);
      else if (state.prefix === null) end(state, 'none', now);
      else if ((await pull.bucket.head(state.prefix + MANIFEST)) !== null) end(state, 'present', now);
      else {
        state.phase = 'pulling';
        goOn(state, now);
        log({ pulling: state.prefix, pages: state.pages });
      }
      // Only a whole step, the bucket's answer included, clears the count: a listing that succeeds again does not.
      state.errors = 0;
    } else {
      const outcome = await pullStep(state, deps, pull.get, pull.bucket);
      state.errors = 0;
      if (outcome === 'more') goOn(state, now);
      else end(state, outcome === 'done' ? 'pulled' : outcome, now);
    }
  } catch (error) {
    state.errors += 1;
    state.next_at = now + RETRY_MS;
    log({ pull_error: error instanceof Error ? error.name : 'unknown', errors: state.errors });
    if (state.errors >= MAX_ERRORS) {
      end(state, state.phase === 'listing' ? 'list_failed' : 'storage_error', now);
      state.errors = 0;
    }
  }
  deps.kv.put(PULL_KEY, state);
  // `end` may have changed the phase.
  return { stepped: true, next: (state.phase as PullState['phase']) === 'done' ? Infinity : state.next_at };
}

/**
 * When the copy's next step is due, the pull-back's included: Infinity without the binding, while `held` and with
 * nothing to do; while the pull-back's check has not listed the namespace, only its own steps.
 */
export function copyDue(deps: CopyDeps, held = false): number {
  const copy = copyOnlyDue(deps, held);
  if (held) return copy;
  const pull = pullDue(deps);
  return pullHolds(deps) ? pull : Math.min(pull, copy);
}

/**
 * The app's copy step from its Alarm (README): the pull-back's step when one is due, else the copy's (copy.ts), at
 * most one of them an invocation; answers when the next is due. `held` takes no step.
 */
export async function runCopy(deps: CopyDeps, now: number, held = false): Promise<number> {
  if (held) return runCopyOnly(deps, now, true);
  // The copy counts from the invocation that found the binding, even when the pull-back's check takes it.
  foundCopy(deps, now);
  const pulled = await runPull(deps, now);
  if (pullHolds(deps)) return pulled.next;
  if (!pulled.stepped) return Math.min(pulled.next, await runCopyOnly(deps, now, false));
  const copy = copyOnlyDue(deps, false);
  return Math.min(pulled.next, copy === Infinity ? Infinity : Math.max(copy, now + CONTINUE_MS));
}

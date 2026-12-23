/**
 * The second copy of Mail Hero's newest complete snapshot (docs/native-backup.md「第二副本」): from BACKUP_STORE into
 * Mail Hero's Dropbox namespace `mail-hero-copies` through Storage's BackupObjects (binding BACKUP_COPIES, the shared
 * @ziyixi/backup-copy). Only new objects are created. A snapshot's manifest names its object files by their mail-store
 * key (`objects/<sha256 of the key>.bin`) and a key's bytes never change, so the namespace keeps each object file once,
 * at that path without the snapshot's prefix (the `target`), wherever BACKUP_STORE holds its bytes
 * (native-backup-format.ts fileKey); a copy skips those the last complete copy's manifest named, and lists the
 * namespace's `objects/` once when that manifest is not in BACKUP_STORE any more (or there is no copy yet). Then the
 * snapshot's control files and database pages under its own prefix, and its manifest last: a copy is
 * complete only once its manifest is there.
 *
 * The coordinator's Alarm takes a copy step only in an invocation with nothing else to do: no snapshot running or
 * holding its lease, no maintenance mode, no job and no maintenance pass due (coordinator.ts), so the copy never holds
 * up mail and never runs beside a snapshot. A step reads BACKUP_STORE and calls BackupObjects only: no D1 query, no
 * MAIL_STORE read, nothing of a mail's content parsed or logged (the library logs prefixes, counts and codes). The
 * copy's state is the object's key-value storage (`second_copy`, and the newest snapshot under NEWEST_KEY), which no
 * snapshot holds (its control export names its tables). Without the binding nothing is copied and Ops hears nothing.
 */
import {
  contentHashOf,
  COPY_KEY,
  copyDue,
  copyFacts,
  copyOps,
  isCount,
  isRecord,
  manifestJson,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type CopyKv,
  type CopyState,
  type Newest,
  type SourceObject,
} from '@ziyixi/backup-copy';
import { fileKey } from './native-backup-format.ts';

/** The newest complete snapshot, as the runner completed it (recordNewest): the copy's `newest`. */
export const NEWEST_KEY = 'second_copy_newest';
/** Where the namespace keeps every object file once; the copy lists it when it must. */
export const OBJECTS_ROOT = 'objects/';
/** The second copy is stale once the snapshot it holds completed this long ago: backup_stale's own bound (alerts.ts). */
export const SECOND_COPY_STALE_MS = 36 * 3_600_000;
export const FORMAT = 'mailhero.native-backup.v2';
export const MANIFEST_KEY = /^snapshots-v2\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\/manifest\.json$/;
const OBJECT_PATH = /^objects\/[0-9a-f]{64}\.bin$/;
const HASH = /^[0-9a-f]{64}$/;

/** The bindings the copy reads. */
export interface CopyEnv {
  readonly BACKUP_STORE?: R2Bucket;
  readonly BACKUP_COPIES?: BackupObjects;
}

/** A manifest's files (native-backup-format.ts NativeBackupFile), or null when it is not a v2 manifest. */
function files(manifest: string): Record<string, unknown>[] | null {
  const value = manifestJson(manifest, FORMAT);
  if (value === null || value.version !== 2 || !Array.isArray(value.files)) return null;
  return (value.files as unknown[]).every(isRecord) ? (value.files as Record<string, unknown>[]) : null;
}

/**
 * A complete snapshot's objects before its manifest: its object files first, each with the namespace path its
 * manifest names as its target and marked shared, then its other files under the snapshot's prefix; or what is wrong.
 */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  const listed = files(manifest);
  if (listed === null) return 'manifest_invalid';
  const objects: SourceObject[] = [];
  const rest: SourceObject[] = [];
  for (const file of listed) {
    if (typeof file.path !== 'string' || !isCount(file.bytes)) return 'manifest_invalid';
    if (file.kind === 'object') {
      const { path, sha256, shared } = file;
      if (!OBJECT_PATH.test(path) || typeof sha256 !== 'string' || !HASH.test(sha256)) return 'manifest_invalid';
      const key = fileKey(prefix, { path, sha256, ...(shared === true ? { shared } : {}) });
      objects.push({ key, target: path, bytes: file.bytes, shared: true });
    } else rest.push({ key: prefix + file.path, bytes: file.bytes });
  }
  return [...objects, ...rest];
}

/** The object files a manifest names, by their namespace path: after its copy completed, those are there. */
export function sharedObjects(manifest: string): ReadonlySet<string> {
  return new Set(
    (files(manifest) ?? [])
      .filter((file) => file.kind === 'object' && typeof file.path === 'string')
      .map((file) => file.path as string),
  );
}

/** The newest complete snapshot the runner recorded, or null. */
export function newestSnapshot(kv: CopyKv): Newest | null {
  const value = kv.get<Newest>(NEWEST_KEY);
  return isRecord(value) && typeof value.prefix === 'string' && Number.isSafeInteger(value.backup_at) ? value : null;
}

/**
 * Records the snapshot the runner just completed (its marker's manifest key, and when it was verified) as the newest;
 * nothing for anything else. Answers whether it changed.
 */
export function recordNewest(kv: CopyKv, completed: { key: string; verified_at: string } | null): boolean {
  if (completed === null || !MANIFEST_KEY.test(completed.key)) return false;
  const backupAt = Date.parse(completed.verified_at);
  if (!Number.isSafeInteger(backupAt)) return false;
  const prefix = completed.key.slice(0, -'manifest.json'.length);
  const current = newestSnapshot(kv);
  if (current?.prefix === prefix && current.backup_at === backupAt) return false;
  kv.put(NEWEST_KEY, { prefix, backup_at: backupAt });
  return true;
}

/** Without the binding nothing reads the key-value storage: the copy is not configured. */
function deps(env: CopyEnv, kv: CopyKv): CopyDeps {
  const configured = env.BACKUP_COPIES !== undefined && env.BACKUP_STORE !== undefined;
  return {
    kv,
    copies: env.BACKUP_COPIES,
    newest: configured ? newestSnapshot(kv) : null,
    source: { bucket: env.BACKUP_STORE, objects: copyObjects, shared: sharedObjects, listed: OBJECTS_ROOT },
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a snapshot runs or holds its lease. */
export function runSecondCopy(env: CopyEnv, kv: CopyKv, now: number, held: boolean): Promise<number> {
  return runCopy(deps(env, kv), now, held);
}

/** When the next copy step is due: Infinity without the binding, while `held`, or with nothing to copy. */
export function secondCopyDue(env: CopyEnv, kv: CopyKv, held: boolean): number {
  return copyDue(deps(env, kv), held);
}

/** The status's view: not_configured without the binding. */
export function secondCopyFacts(env: CopyEnv, kv: CopyKv): CopyFacts {
  return copyFacts(deps(env, kv));
}

/**
 * Ops' view (ops-core.ts): the counters second_copy_at_ms and second_copy_backup_at_ms, and the warnings
 * second_copy_failed and second_copy_stale (the copied snapshot older than backup_stale's 36 hours). Nothing when not
 * configured, or when the coordinator did not answer the facts.
 */
export function secondCopyOps(facts: CopyFacts | null | undefined, now: number) {
  return copyOps(facts, now, SECOND_COPY_STALE_MS);
}

// ---- Rolling retention ------------------------------------------------------------------------------------------

/*
 * The copy keeps the newest KEEP_SNAPSHOTS complete snapshots (owner 2026-12-10; docs/backup-second-copies.md "Rolling
 * retention"). Once a day, in an Alarm invocation with nothing else due and only while the copy is idle with the newest
 * snapshot copied (status ok), a retention job lists `snapshots-v2/`, keeps the newest seven complete ones and
 * Storage's last drill-proven snapshot, and retires older unpinned snapshots, listing each retired day again for its
 * files; both listings go on over as many steps as they need. It retires only those files in `objects/` that no kept
 * manifest names. Without verified bytes for every kept manifest, no object file leaves. It writes a storage-cleanup-v1
 * manifest of at most MAX_RETIRED entries, with the kept manifests as its roots, and asks Storage to `retire` it: Storage checks every
 * root and entry again, moves the entries into the namespace's trash and deletes them only after its grace period.
 * A copy that starts or completes while a job runs (its copied snapshot changes) drops the job: it plans again later.
 * Nothing here reads a mail's content: keys, revisions, sizes, hashes and the manifests' intake sequence only.
 *
 * Another lineage's snapshots are held (`lineage`): on a new account, or after the coordinator lost its state, the
 * namespace still holds the old snapshots, and the new account's first seven would otherwise retire them within a week,
 * the only copy left of that mail. A plan that would retire a snapshot cut at a higher intake sequence (`cut_seq`) than
 * the copied one, or one it cannot read, retires nothing for LINEAGE_HOLD_MS, while Ops warns
 * second_copy_retention_held; after that it retires as before, into Storage's trash for its grace period.
 */
export const KEEP_SNAPSHOTS = 7;
export const RETENTION_KEY = 'second_copy_retention';
export const RETENTION_INTERVAL_MS = 86_400_000;
export const RETENTION_RETRY_MS = 3_600_000;
/** Storage's bounds on one cleanup manifest (storage/worker/src/cleanup.ts): its entries and its JSON. */
export const MAX_RETIRED = 1000;
const MAX_ROOTS = 8;
export const MAX_CLEANUP_BYTES = 256 * 1024;
/** The snapshot listings read at most this many pages a step; `objects/` at most OBJECT_PAGES_PER_STEP. */
export const SNAPSHOT_PAGES = 40;
export const OBJECT_PAGES_PER_STEP = 10;
/** How long another lineage's snapshots are held before the retention retires them after all. */
export const LINEAGE_HOLD_MS = 60 * 86_400_000;
/** The largest manifest the lineage check reads back from the namespace. */
export const MAX_LINEAGE_MANIFEST_BYTES = 64 * 1024 * 1024;
export const SNAPSHOTS_ROOT = 'snapshots-v2/';
const CLEANUP_PREFIX = '.storage-cleanup/';
const NAMESPACE = 'mail-hero-copies';
const SNAPSHOT_PREFIX = /^snapshots-v2\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\//;
/** The snapshot a file under SNAPSHOTS_ROOT belongs to (its prefix), and its day. */
const snapshotOf = (key: string): string | null => SNAPSHOT_PREFIX.exec(key)?.[0] ?? null;
const dayOf = (key: string): string => key.slice(SNAPSHOTS_ROOT.length, SNAPSHOTS_ROOT.length + 10);

/** One listed object as the cleanup manifest names it. */
export interface Listed {
  readonly key: string;
  readonly revision: string;
  readonly size_bytes: number;
  readonly content_hash: string;
}
export interface RetentionJob {
  readonly proven?: string | null;
  /** The copied snapshot the job planned with: another one drops the job. */
  readonly copied: string;
  readonly kept: readonly { readonly key: string; readonly revision: string; readonly content_hash: string }[];
  entries: Listed[];
  /** The retired days (`snapshots-v2/<date>/`) whose files the job still lists; absent in a job of an earlier release. */
  days?: string[];
  /** Whether the job then lists `objects/`; `cursor` is where the listing under way (a day's, then this one) goes on. */
  objects: boolean;
  cursor: string;
  /** Files were left out at a bound (MAX_RETIRED, the manifest's bytes): the next job comes within the hour. */
  cut: boolean;
  /** Object files were not considered: a kept manifest was not in BACKUP_STORE with the namespace's bytes. */
  unchecked: boolean;
  /** The cleanup manifest this job wrote, once it did: a later step only asks Storage to retire it again. */
  manifest_id?: string;
}
/** The daily listing of `snapshots-v2/` under way: one file of each snapshot seen so far, its manifest once seen. */
interface SnapshotListing {
  readonly copied: string;
  readonly cursor: string;
  readonly found: readonly Listed[];
}
export interface RetentionState {
  next_at: number;
  job: RetentionJob | null;
  listing?: SnapshotListing;
  /** Object files no kept snapshot names may be left: the next job lists `objects/` with no snapshot to retire too. */
  objects_pending?: boolean;
  /** Since when the retention holds another lineage's snapshots, and why; absent once it plans with none. */
  held?: RetentionHold;
  last: { readonly at: number; readonly code: string; readonly manifest_id?: string; readonly entries?: number } | null;
}
export interface RetentionHold {
  readonly code: 'lineage_changed' | 'lineage_unchecked';
  readonly since: number;
}
/** BackupObjects with `retire`, which Storage gives a namespace under rolling retention. */
interface Retiring extends BackupObjects {
  provenBackup(): Promise<string | null>;
  retire(manifestId: string): Promise<unknown>;
}

const retiring = (copies: BackupObjects | undefined): copies is Retiring =>
  copies !== undefined && typeof (copies as Partial<Retiring>).retire === 'function';

function listed(value: unknown): Listed | null {
  if (
    !isRecord(value) ||
    typeof value.key !== 'string' ||
    typeof value.revision !== 'string' ||
    !isCount(value.size_bytes) ||
    typeof value.content_hash !== 'string'
  )
    return null;
  return { key: value.key, revision: value.revision, size_bytes: value.size_bytes, content_hash: value.content_hash };
}

/** One listing page: its objects and the continuation, or null when the answer is not one. */
export async function listPage(
  copies: BackupObjects,
  prefix: string,
  cursor: string,
): Promise<{ objects: Listed[]; next: string } | null> {
  const answer = await copies.list(prefix, cursor, 100);
  if (!isRecord(answer) || !Array.isArray(answer.objects) || typeof answer.next_cursor !== 'string') return null;
  const objects = answer.objects.map(listed);
  return objects.every((item) => item !== null) ? { objects, next: answer.next_cursor } : null;
}

/**
 * What a listing of `snapshots-v2/` retires: it keeps the newest KEEP_SNAPSHOTS complete snapshots' manifests (newest
 * first) and every other complete one of the oldest kept one's day, and retires every file under a snapshot prefix of
 * an earlier day (complete or not), in key order. A day is kept whole because a name orders snapshots by day only (the
 * id after it is random): cutting inside a day could retire a newer snapshot and keep an older one
 * (contracts/backup-retention-v1 rule 3). The proven snapshot stays even outside those days (rule 4).
 */
export function plan(files: readonly Listed[], proven: string | null = null): { kept: Listed[]; retired: Listed[] } {
  const manifests = files.filter((file) => MANIFEST_KEY.test(file.key)).sort((a, b) => (a.key < b.key ? 1 : -1));
  if (manifests.length <= KEEP_SNAPSHOTS) return { kept: manifests, retired: [] };
  // More than KEEP_SNAPSHOTS manifests: the last kept one is there.
  const oldest = dayOf(manifests.at(KEEP_SNAPSHOTS - 1)?.key ?? '');
  const kept = manifests.filter(
    (file) => dayOf(file.key) >= oldest || (proven !== null && file.key === proven + 'manifest.json'),
  );
  const retired = files
    .filter(
      (file) =>
        SNAPSHOT_PREFIX.test(file.key) && dayOf(file.key) < oldest && (proven === null || !file.key.startsWith(proven)),
    )
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  return { kept, retired };
}

/** A monthly pin can outlive the local bucket's daily rotation. Use only the listed revision of its copy. */
async function referenced({ bucket, copies }: Step, job: RetentionJob): Promise<ReadonlySet<string> | null> {
  const names = new Set<string>();
  for (const manifest of job.kept) {
    const object = await bucket.get(manifest.key);
    let bytes: Uint8Array<ArrayBuffer>;
    if (object !== null) bytes = new Uint8Array(await object.arrayBuffer());
    else {
      if (!job.proven || manifest.key !== job.proven + 'manifest.json' || copies.get === undefined) return null;
      const remote = await copies.get(manifest.key);
      if (remote === null) return null;
      const meta = listed(remote.metadata);
      if (meta === null || meta.revision !== manifest.revision || meta.size_bytes > MAX_LINEAGE_MANIFEST_BYTES) {
        await remote.body.cancel();
        return null;
      }
      bytes = new Uint8Array(await new Response(remote.body).arrayBuffer());
    }
    if ((await contentHashOf(bytes)) !== manifest.content_hash) return null;
    const objects = sharedObjects(new TextDecoder().decode(bytes));
    if (objects.size === 0) return null;
    for (const name of objects) names.add(name);
  }
  return names;
}

/** The intake sequence a v2 manifest was cut at, or null. */
export function cutSeq(manifest: string): number | null {
  const value = manifestJson(manifest, FORMAT);
  return value !== null && value.version === 2 && isCount(value.cut_seq) ? value.cut_seq : null;
}

/**
 * Whether the snapshots a plan retires are the copied one's lineage: null when the newest and the oldest retired
 * manifest were cut at an intake sequence no higher than the copied snapshot's (the coordinator's sequence only grows),
 * or when no complete snapshot is retired; else what holds them. The oldest counts because a new account's own
 * snapshots are the newest retired ones from its second week on. The copied manifest is read from BACKUP_STORE, the
 * retired ones from the namespace.
 */
async function lineage(
  copies: BackupObjects,
  bucket: R2Bucket,
  copied: string,
  retired: readonly Listed[],
): Promise<RetentionHold['code'] | null> {
  const manifests = retired.filter((file) => MANIFEST_KEY.test(file.key));
  const ends = new Set([...manifests.slice(-1), ...manifests.slice(0, 1)]);
  if (ends.size === 0) return null;
  if (copies.get === undefined) return 'lineage_unchecked';
  const own = await bucket.get(copied + 'manifest.json');
  const ownSeq = own === null ? null : cutSeq(new TextDecoder().decode(await own.arrayBuffer()));
  if (ownSeq === null) return 'lineage_unchecked';
  for (const file of ends) {
    if (file.size_bytes > MAX_LINEAGE_MANIFEST_BYTES) return 'lineage_unchecked';
    // Called on the binding itself: a service binding's stub would make a bound method a remote call.
    const theirs = await copies.get(file.key);
    const theirSeq = theirs === null ? null : cutSeq(await new Response(theirs.body).text());
    if (theirSeq === null) return 'lineage_unchecked';
    if (theirSeq > ownSeq) return 'lineage_changed';
  }
  return null;
}

function retentionState(kv: CopyKv): RetentionState {
  const value = kv.get<RetentionState>(RETENTION_KEY);
  return isRecord(value) && Number.isSafeInteger(value.next_at) ? value : { next_at: 0, job: null, last: null };
}

/**
 * The hold Ops warns about (second_copy_retention_held): its code and when it ends; null when none holds, and without
 * the binding, which reads nothing.
 */
export function retentionHold(
  env: CopyEnv,
  kv: CopyKv,
  now: number,
): { code: RetentionHold['code']; until: number } | null {
  if (env.BACKUP_COPIES === undefined) return null;
  const held = retentionState(kv).held;
  if (!isRecord(held) || !Number.isSafeInteger(held.since)) return null;
  const until = held.since + LINEAGE_HOLD_MS;
  return until > now ? { code: held.code, until } : null;
}

/** The snapshot the copy holds while it is idle with the newest one copied (status ok); null otherwise. */
function idleCopy(env: CopyEnv, kv: CopyKv): string | null {
  if (secondCopyFacts(env, kv).status !== 'ok') return null;
  return kv.get<CopyState>(COPY_KEY)?.copied?.prefix ?? null;
}

/**
 * When the next retention step is due: Infinity without the binding (or Storage's `retire`), while `held`, and while
 * the copy is not idle with the newest snapshot copied.
 */
export function retentionDue(env: CopyEnv, kv: CopyKv, held: boolean): number {
  if (held || env.BACKUP_STORE === undefined || !retiring(env.BACKUP_COPIES) || idleCopy(env, kv) === null)
    return Infinity;
  return retentionState(kv).next_at;
}

/** The manifest id of a retention written at `now`: `retention-<UTC time>`. */
export function retentionId(now: number): string {
  return (
    'retention-' +
    new Date(now)
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'z')
      .toLowerCase()
  );
}

/** The cleanup manifest's bytes and how many of the job's entries it names: cut until it is within Storage's bound. */
function cleanupManifest(
  id: string,
  now: number,
  job: RetentionJob,
): { bytes: Uint8Array<ArrayBuffer>; entries: number } {
  const entries = job.entries.slice(0, MAX_RETIRED);
  for (;;) {
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        format: 'storage-cleanup-v1',
        manifest_id: id,
        namespace: NAMESPACE,
        created_at: new Date(now).toISOString(),
        roots: job.kept.map((root) => ({ namespace: NAMESPACE, key: root.key, revision: root.revision })),
        entries,
      }),
    );
    if (bytes.byteLength <= MAX_CLEANUP_BYTES) return { bytes, entries: entries.length };
    entries.length = Math.floor(entries.length * 0.9);
  }
}

const errorCode = (error: unknown): string =>
  error instanceof Error && /^[A-Z][A-Z_]{0,47}$/.test(error.message) ? error.message.toLowerCase() : 'internal';

/** How a retention step records its state: the hold it leaves, a saved job, or its end. */
interface Recorder {
  /** The hold as this step leaves it: the plan sets or clears it, every other step keeps it. */
  held: RetentionHold | undefined;
  save(job: RetentionJob | null, nextAt?: number, code?: string): void;
  /** Saves a snapshot listing that goes on in the next step. */
  saveListing(listing: SnapshotListing): void;
  end(code: string, job: RetentionJob | null, nextIn: number): void;
}
function recorder(kv: CopyKv, state: RetentionState, now: number): Recorder {
  const holding = () => (record.held === undefined ? {} : { held: record.held });
  const record: Recorder = {
    held: state.held,
    save(job, nextAt = state.next_at, code) {
      kv.put(RETENTION_KEY, {
        next_at: nextAt,
        job,
        ...(state.objects_pending === undefined ? {} : { objects_pending: state.objects_pending }),
        ...holding(),
        last: code === undefined ? state.last : { at: now, code },
      } satisfies RetentionState);
    },
    saveListing(listing) {
      kv.put(RETENTION_KEY, { ...state, listing } satisfies RetentionState);
    },
    end(code, job, nextIn) {
      const retired = job?.manifest_id === undefined ? {} : { entries: job.entries.length };
      kv.put(RETENTION_KEY, {
        next_at: now + nextIn,
        job: null,
        objects_pending: job === null ? state.objects_pending === true : job.cut || job.unchecked,
        ...holding(),
        last: {
          at: now,
          code,
          ...(job?.manifest_id === undefined ? {} : { manifest_id: job.manifest_id, ...retired }),
        },
      } satisfies RetentionState);
      console.log(JSON.stringify({ second_copy_retention: { code, ...retired } }));
    },
  };
  return record;
}

/** What one retention step works with. */
interface Step {
  readonly proven: string | null;
  readonly copies: Retiring;
  readonly bucket: R2Bucket;
  readonly copied: string;
  readonly state: RetentionState;
  readonly now: number;
  readonly record: Recorder;
}

/** Reads the next pages of the snapshot listing: every snapshot by one file (its manifest, when it has one) once the
 * listing is complete, null while it goes on in the next step. */
async function listSnapshots({ copies, copied, state, record }: Step): Promise<Listed[] | 'list_invalid' | null> {
  // A listing begun before the newest copy cannot name that copy: list again.
  const begun = state.listing?.copied === copied ? state.listing : undefined;
  const found = new Map((begun?.found ?? []).map((file) => [snapshotOf(file.key), file]));
  let cursor = begun?.cursor ?? '';
  for (let pages = 0; pages < SNAPSHOT_PAGES; pages += 1) {
    const answer = await listPage(copies, SNAPSHOTS_ROOT, cursor);
    if (answer === null) return 'list_invalid';
    for (const file of answer.objects) {
      const snapshot = snapshotOf(file.key);
      if (snapshot !== null && (MANIFEST_KEY.test(file.key) || !found.has(snapshot))) found.set(snapshot, file);
    }
    cursor = answer.next;
    if (cursor === '') return [...found.values()];
  }
  record.saveListing({ copied, cursor, found: [...found.values()] });
  return null;
}

/** A step without a job: list the snapshots, check the lineage, and save the job that retires the old ones. */
async function planJob(step: Step): Promise<void> {
  const { copies, bucket, copied, proven, state, now, record } = step;
  const files = await listSnapshots(step);
  if (files === null) return;
  if (files === 'list_invalid') {
    record.end(files, null, RETENTION_RETRY_MS);
    return;
  }
  const { kept, retired } = plan(files, proven);
  if (proven !== null && !kept.some((file) => file.key === proven + 'manifest.json')) {
    record.end('proven_missing', null, RETENTION_RETRY_MS);
    return;
  }
  if (kept.length > MAX_ROOTS) {
    record.end('too_many_roots', null, RETENTION_INTERVAL_MS);
    return;
  }
  if (!kept.some((file) => file.key === copied + 'manifest.json')) {
    record.end('copied_not_kept', null, RETENTION_RETRY_MS);
    return;
  }
  if (kept.length < KEEP_SNAPSHOTS || (retired.length === 0 && state.objects_pending !== true)) {
    record.held = undefined;
    record.end('nothing', null, RETENTION_INTERVAL_MS);
    return;
  }
  const hold = await lineage(copies, bucket, copied, retired);
  const held = hold === null ? undefined : { code: hold, since: state.held?.since ?? now };
  record.held = held;
  if (held !== undefined && now - held.since < LINEAGE_HOLD_MS) {
    record.end(held.code, null, RETENTION_INTERVAL_MS);
    return;
  }
  record.save({
    copied,
    proven,
    kept: kept.map((file) => ({ key: file.key, revision: file.revision, content_hash: file.content_hash })),
    entries: [],
    days: [...new Set(retired.map((file) => SNAPSHOTS_ROOT + dayOf(file.key) + '/'))],
    objects: true,
    cursor: '',
    cut: false,
    unchecked: false,
  });
}

/** Adds the files of the retired days to the job, up to MAX_RETIRED, a few pages a step; the proven snapshot's stay. */
async function collectSnapshots({ copies, record }: Step, job: RetentionJob, days: string[]): Promise<void> {
  for (let pages = 0; pages < SNAPSHOT_PAGES; pages += 1) {
    const [day] = days;
    if (day === undefined) break;
    const answer = await listPage(copies, day, job.cursor);
    if (answer === null) {
      record.end('list_invalid', null, RETENTION_RETRY_MS);
      return;
    }
    const retired = answer.objects.filter((file) => {
      const snapshot = snapshotOf(file.key);
      return snapshot !== null && snapshot !== job.proven;
    });
    const room = MAX_RETIRED - job.entries.length;
    job.entries.push(...retired.slice(0, room));
    if (retired.length > room) {
      job.cut = true;
      job.objects = false;
      job.cursor = '';
      days.length = 0;
      break;
    }
    job.cursor = answer.next;
    if (job.cursor === '') days.shift();
  }
  record.save(job);
}

/** Adds the object files of a page that no kept snapshot names to the job, up to MAX_RETIRED. */
function addUnreferenced(job: RetentionJob, objects: readonly Listed[], names: ReadonlySet<string>): void {
  for (const object of objects) {
    if (!OBJECT_PATH.test(object.key) || names.has(object.key)) continue;
    if (job.entries.length >= MAX_RETIRED) {
      job.cut = true;
      return;
    }
    job.entries.push(object);
  }
}

/** Lists a few pages of `objects/` for files no kept snapshot names; true when the step ends here. */
async function collectObjects(step: Step, job: RetentionJob): Promise<boolean> {
  const { copies, record } = step;
  const names = await referenced(step, job);
  if (names === null) {
    job.objects = false;
    job.unchecked = true;
  }
  for (let pages = 0; names !== null && job.objects && pages < OBJECT_PAGES_PER_STEP; pages += 1) {
    const answer = await listPage(copies, OBJECTS_ROOT, job.cursor);
    if (answer === null) {
      record.end('list_invalid', null, RETENTION_RETRY_MS);
      return true;
    }
    addUnreferenced(job, answer.objects, names);
    job.cursor = answer.next;
    if (job.cursor === '' || job.cut) job.objects = false;
  }
  record.save(job);
  return job.objects;
}

/** Writes the job's cleanup manifest once, then asks Storage to retire it. */
async function retireJob({ copies, now, record }: Step, job: RetentionJob): Promise<void> {
  if (job.entries.length === 0) {
    record.end('nothing', job, RETENTION_INTERVAL_MS);
    return;
  }
  if (job.manifest_id === undefined) {
    const id = retentionId(now);
    const manifest = cleanupManifest(id, now, job);
    if (manifest.entries < job.entries.length) {
      job.entries = job.entries.slice(0, manifest.entries);
      job.cut = true;
    }
    const body = new Blob([manifest.bytes]).stream() as ReadableStream<Uint8Array>;
    await copies.create(
      CLEANUP_PREFIX + id + '.json',
      manifest.bytes.byteLength,
      await contentHashOf(manifest.bytes),
      body,
    );
    job.manifest_id = id;
    record.save(job);
  }
  try {
    await copies.retire(job.manifest_id);
  } catch (error) {
    // An earlier ask started it and its answer was lost.
    if (!(error instanceof Error && error.message === 'MANIFEST_REUSED')) {
      // Another batch runs in Storage (BUSY), or the ask failed: ask again within the hour, with the same manifest.
      record.save(job, now + RETENTION_RETRY_MS, errorCode(error));
      return;
    }
  }
  record.end('retired', job, job.cut ? RETENTION_RETRY_MS : RETENTION_INTERVAL_MS);
}

/** One retention step due at `now`. */
export async function runRetention(env: CopyEnv, kv: CopyKv, now: number): Promise<void> {
  const copies = env.BACKUP_COPIES,
    bucket = env.BACKUP_STORE;
  const copied = idleCopy(env, kv);
  if (!retiring(copies) || bucket === undefined || copied === null) return;
  const state = retentionState(kv);
  const record = recorder(kv, state, now);
  const { job } = state;
  if (job !== null && job.copied !== copied) {
    // A copy ran since the job planned: what the kept snapshots name may have changed. Plan again.
    record.save(null);
    return;
  }
  try {
    const proven = await copies.provenBackup();
    if (job !== null && (job.proven ?? null) !== proven) {
      record.save(null);
      return;
    }
    const step: Step = { copies, bucket, copied, proven, state, now, record };
    if (job === null) {
      await planJob(step);
      return;
    }
    if (job.days !== undefined && job.days.length > 0) {
      await collectSnapshots(step, job, job.days);
      return;
    }
    if (job.objects && job.manifest_id === undefined && (await collectObjects(step, job))) return;
    await retireJob(step, job);
  } catch (error) {
    record.end(errorCode(error), null, RETENTION_RETRY_MS);
  }
}

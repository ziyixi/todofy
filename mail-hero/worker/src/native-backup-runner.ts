import { readCapped } from '@ziyixi/proto/read-capped';
import { ScheduledJob, type Job, type Progress as JobProgress, type Slot } from '@ziyixi/worker-jobs';
import type { Env } from './types.ts';
import { BackupState } from './backup-state.ts';
import { canonicalJSON } from './backup.ts';
import { sha256Bytes, sha256Stream } from './backup-checksum.ts';
import { ARCHIVE_BATCH, archiveDeletions, journalPage, oldDeletions, type Deletion } from './deletion-journal.ts';
import {
  abandonNativeBackupStep,
  pruneNativeBackupsStep,
  reserveNativeBackup,
  writeNativeVerifiedMarker,
} from './native-backup-artifacts.ts';
import type {
  NativeBackupFile,
  NativeBackupManifest,
  NativeBackupMarker,
  NativeBackupObject,
} from './native-backup-format.ts';

/** Mail Hero's `[[jobs]]` (app.toml), which `python3 tools/service-catalog/catalog.py` writes here; docs/jobs.md. */
// prettier-ignore
export const JOBS = {
  // BEGIN service-catalog jobs
  'mail-hero-backup': { id: 'mail-hero-backup', schedule: '17 4 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 120, giveUpHours: 24 },
  // END service-catalog jobs
} as const satisfies Readonly<Record<string, Job>>;
/** Snapshots one scheduled time may start. Each pauses parsing and delivery for up to its lease, so after a second
 * failure the next day's is waited for. */
const SLOT_TRIES = 2;
/** How soon an Alarm's steps are done again whose checkpoint could not be saved. */
const CHECKPOINT_RETRY_MS = 30_000;
const MIB = 1024 * 1024;
const SOURCE_LIMIT = 32 * MIB;
const MANIFEST_LIMIT = 4 * MIB;
// Includes database/control exports and source objects. This is a safety bound,
// not a promise about the remaining account-wide Free allowance.
const MAX_FILES = 10_000;
// deletion-journal.ts keeps JOURNAL_DAYS of entries, two a mail: at most 36,000 at the default intake cap of 300 mails a
// day. This many also just fit MANIFEST_LIMIT.
const MAX_JOURNAL_ENTRIES = 40_000;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * MIB;
// One Alarm tick's work. Workers Free gives a Durable Object invocation 30 s of CPU, 15 minutes of wall time and
// 1,000 subrequests to Cloudflare services (each R2 call or D1 query), at most 50 of them D1 queries. A tick stops
// far inside each, so the coordinator's own calls in the same Alarm still fit.
const TICK_MS = 10_000;
const TICK_BYTES = 8 * MIB;
const TICK_SUBREQUESTS = 400;
const TICK_QUERIES = 20;
// Objects copied at once. Each copy makes four R2 calls (two source reads, the write and its readback) and has at
// most one waiting for response headers; an invocation may have six waiting, and more would only queue.
const COPY_GROUP = 6;
// The most one step spends: a copy group, or a deletion-journal page (a list and 20 reads). A step starts only
// with this much left, and each spends at most one D1 query.
const STEP_SUBREQUESTS = COPY_GROUP * 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// A request ID is deduplicated for this long; older ones are pruned, so the cap below bounds one window, not the
// object's lifetime.
const REQUEST_WINDOW_MS = 30 * 86_400_000;
const MAX_REQUESTS = 1000;
type Lease = NonNullable<ReturnType<BackupState['current']>>;
/** A copy the previous Worker recorded in native_backup_copies. */
type CopyRow = {
  path: string;
  kind: NativeBackupFile['kind'];
  bytes: number;
  sha256: string;
  object_key: string | null;
};
/** The snapshot coordinator's exports (backup-state.ts) as this runner reads them. */
type SchemaExport = { tables: string[] };
type TableExport = { next_offset: number | null };
type ObjectsExport = { objects: NativeBackupObject[]; next_cursor: string | null; complete: boolean };
/** The message columns validation reads to find the files a message refers to. */
type MessageRefs = {
  cursor: number;
  content_deleted_at: string | null;
  raw_expired_at: string | null;
  origin: string;
  raw_key: string | null;
  parsed_key: string | null;
  parse_state: string;
};
/** The delivery columns validation reads to find its payload and its message. */
type DeliveryRefs = {
  cursor: number;
  live_message_id: string | null;
  content_deleted_at: string | null;
  payload_key: string | null;
  state: string;
  last_error: string | null;
  payload_size_bytes: number;
  payload_sha256: string;
};
type StepResult = { bytes: number; stop?: boolean };
type Phase =
  | 'idle'
  | 'begin'
  | 'waiting'
  | 'export'
  | 'inventory'
  | 'copy'
  | 'journal'
  | 'validate'
  | 'manifest'
  | 'commit'
  | 'marker'
  | 'prune'
  | 'cleanup'
  | 'complete'
  | 'failed';
interface Run {
  phase: Phase;
  next_at: number;
  error: string | null;
  manual_required?: boolean;
  /** The backup_now run (ops-catalog.ts) this snapshot belongs to, set by startManual: a manual snapshot. */
  op_run_id?: string;
  /** A scheduled snapshot's: its time (JOBS) and which try of it this is; none for a manual or requested one. */
  slot?: number;
  try?: number;
  id?: string;
  prefix?: string;
  date?: string;
  max_bytes?: number;
  section?: 'control' | 'schema' | 'table';
  tables?: string[];
  table_index?: number;
  offset?: number;
  inventory_cursor?: string | null;
  object_cursor?: string | undefined;
  journal_done?: boolean;
  /** The last journal page had entries to read one by one. */
  journal_short?: boolean;
  inventory_count?: number;
  inventory_bytes?: number;
  /** Journal entries this snapshot read that may leave for the archive, and those that did. */
  journal_old?: number;
  journal_archived?: number;
  validation_table?: 'messages' | 'deliveries';
  validation_cursor?: number;
  files?: number;
  bytes?: number;
  work?: number;
  source_hash?: string;
  marker?: NativeBackupMarker;
  prune_cursor?: unknown;
  rotated?: boolean;
}
interface Progress {
  objects: NativeBackupObject[];
  files: NativeBackupFile[];
  deletions: Deletion[];
}
/** The end of a manual snapshot, reported once its final phase is saved (in the same synchronous step). */
export interface ManualBackupEnd {
  opRunID: string;
  succeeded: boolean;
  error: string | null;
  files: number | null;
  bytes: number | null;
}
const encode = (value: unknown): Uint8Array => new TextEncoder().encode(canonicalJSON(value));
function fail(code: string): never {
  throw new Error(code);
}
/** A value an earlier phase saved. Its absence would be a bug, so the run fails as an unknown error
 * (native_backup_failed) instead of going on without it. */
function present<T>(value: T | null | undefined, name: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${name}`);
  return value;
}
/** An R2 body's stream: R2 yields bytes, which the Workers types leave as any. */
const r2Bytes = (object: R2ObjectBody): ReadableStream<Uint8Array> => object.body as ReadableStream<Uint8Array>;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
/** What a finished snapshot is to its scheduled time. */
function outcome(run: Run): JobProgress {
  if (run.phase !== 'complete') return { failed: run.error ?? 'native_backup_failed' };
  return { done: { files: run.marker?.object_count ?? 0, bytes: run.marker?.size_bytes ?? 0 } };
}

/** The existing Alarm makes an ordinary private R2 snapshot. A file is recorded
 * only after its entire body is read back and hashed. No archive, encryption,
 * temporary ciphertext, per-MiB jobs or external scheduler is involved. */
export class NativeBackupRunner {
  private readonly storage: DurableObjectStorage;
  private readonly env: Env;
  private readonly backup: BackupState;
  /** What the current tick has spent; steps that can repeat within a tick count their R2 calls and D1 queries. */
  private spent = { bytes: 0, subrequests: 0, queries: 0 };
  private objects: NativeBackupObject[] = [];
  private copiedFiles = new Map<string, NativeBackupFile>();
  private deletions: Deletion[] = [];
  private progressDirty = false;
  private readonly manualEnded: ((end: ManualBackupEnd) => void) | undefined;
  constructor(
    storage: DurableObjectStorage,
    env: Env,
    backup: BackupState,
    manualEnded?: (end: ManualBackupEnd) => void,
  ) {
    this.storage = storage;
    this.env = env;
    this.backup = backup;
    this.manualEnded = manualEnded;
    storage.sql.exec('CREATE TABLE IF NOT EXISTS native_backup_control(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
    if (!storage.sql.exec('SELECT id FROM native_backup_control WHERE id=1').toArray().length) {
      storage.sql.exec(
        'INSERT INTO native_backup_control VALUES(1,?)',
        JSON.stringify({ phase: 'idle', next_at: Date.now(), error: null }),
      );
    }
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS native_backup_copies(path TEXT PRIMARY KEY,kind TEXT NOT NULL,
      bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,object_key TEXT) WITHOUT ROWID`);
    storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS native_backup_deletions(id TEXT NOT NULL,scope TEXT NOT NULL,deleted_at TEXT NOT NULL,PRIMARY KEY(id,scope)) WITHOUT ROWID',
    );
    storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS native_backup_requests(id TEXT PRIMARY KEY,created INTEGER NOT NULL) WITHOUT ROWID',
    );
  }
  private read(): Run {
    return JSON.parse(
      this.storage.sql.exec<{ value: string }>('SELECT value FROM native_backup_control WHERE id=1').one().value,
    ) as Run;
  }
  private save(run: Run): void {
    const value = JSON.stringify(run),
      stored = this.storage.sql
        .exec<{ value: string }>('SELECT value FROM native_backup_control WHERE id=1')
        .one().value;
    if (stored !== value) this.storage.sql.exec('UPDATE native_backup_control SET value=? WHERE id=1', value);
  }
  private active(run: Run): boolean {
    return !['idle', 'complete', 'failed'].includes(run.phase);
  }
  private enabled(): boolean {
    return this.env.NATIVE_BACKUP_ENABLED === 'true';
  }
  /** The scheduled times and how each went, in the object's key-value storage: outside every table a snapshot exports. */
  private job(): ScheduledJob {
    return new ScheduledJob(JOBS['mail-hero-backup'], this.storage.kv);
  }
  /** The daily snapshot's record; none while automatic snapshots are off. */
  reports(now: number) {
    return this.enabled() ? [this.job().report(now)] : [];
  }
  /** Whether a manual or requested snapshot runs. The schedule waits for its end, and is due where it was. */
  private unscheduled(run: Run): boolean {
    return this.active(run) && run.slot === undefined;
  }
  /** When the next tick has work; null while nothing is to come: automatic snapshots are off, or the owner must look. */
  nextWake(): number | null {
    const run = this.read();
    if (run.phase === 'failed' && run.manual_required) return null;
    if (this.unscheduled(run)) return run.next_at;
    return this.active(run) || this.enabled() ? this.job().due() : null;
  }
  status() {
    const run = this.read(),
      wake = this.nextWake();
    return {
      build_sha: this.env.BUILD_SHA ?? null,
      enabled: this.enabled(),
      phase: run.phase,
      next_at: wake === null ? null : new Date(Math.max(wake, Date.now())).toISOString(),
      backup_id: run.id ?? null,
      error: run.error,
      manual_required: !!run.manual_required,
      verification: run.marker?.proof ?? null,
    };
  }
  requestRun(id: string) {
    if (!UUID.test(id)) fail('native_backup_request_invalid');
    this.storage.sql.exec('DELETE FROM native_backup_requests WHERE created<?', Date.now() - REQUEST_WINDOW_MS);
    if (this.storage.sql.exec('SELECT id FROM native_backup_requests WHERE id=?', id).toArray().length) {
      return { version: 2, request_id: id, accepted: true, duplicate: true, ...this.status() };
    }
    this.storage.transactionSync(() => {
      if (this.storage.sql.exec<{ n: number }>('SELECT count(*) n FROM native_backup_requests').one().n >= MAX_REQUESTS)
        fail('native_backup_request_limit');
      this.storage.sql.exec('INSERT INTO native_backup_requests VALUES(?,?)', id, Date.now());
      if (!this.active(this.read())) {
        this.clearCopies();
        this.save({ phase: 'begin', next_at: Date.now(), error: null, files: 0, bytes: 0 });
      }
    });
    return { version: 2, request_id: id, accepted: true, duplicate: false, ...this.status() };
  }
  /** For backup_now (ops-catalog.ts), read without changing anything: a snapshot is running or waiting for its lease
   * (any trigger), or the runner stopped for the owner after a structural failure. */
  manualState(): { active: boolean; manualRequired: boolean } {
    const run = this.read();
    return { active: this.active(run), manualRequired: run.phase === 'failed' && !!run.manual_required };
  }
  /** Starts the snapshot of the backup_now run `opRunID` as requestRun does, marked manual. Its caller found the runner neither active nor stopped for the owner (manualState) in the same
   * transaction: this never clears that stop. */
  startManual(opRunID: string): void {
    const run = this.read();
    if (this.active(run) || (run.phase === 'failed' && run.manual_required)) fail('native_backup_busy');
    this.clearCopies();
    this.save({
      phase: 'begin',
      next_at: Date.now(),
      error: null,
      files: 0,
      bytes: 0,
      op_run_id: opRunID,
    });
  }
  /** The snapshot this runner completed while none has started since: its marker's manifest key and verified time, which
   * the second copy (second-copy.ts) records as its newest. Read only. */
  completed(): { key: string; verified_at: string } | null {
    const run = this.read();
    return run.phase === 'complete' && run.marker ? { key: run.marker.key, verified_at: run.marker.verified_at } : null;
  }
  /** The backup_now run's snapshot while it is the current one: queued until it holds its lease, then running. */
  manualProgress(opRunID: string): 'queued' | 'running' | null {
    const run = this.read();
    if (run.op_run_id !== opRunID || !this.active(run)) return null;
    return run.phase === 'begin' ? 'queued' : 'running';
  }
  private clearCopies(): void {
    this.storage.sql.exec('DELETE FROM native_backup_copies');
    this.storage.sql.exec('DELETE FROM native_backup_deletions');
  }
  /** The run's backup ID while its lease is still ready for the native executor. */
  private ready(run: Run): string {
    if (!run.id || !this.backup.nativeReady(run.id)) fail('native_backup_lease_expired');
    return run.id;
  }
  /** The lease a running snapshot holds; a missing one fails the run as an unknown error. */
  private lease(): Lease {
    return present(this.backup.current(), 'backup lease');
  }
  /** BACKUP_STORE, checked when the run began; losing it later fails the run as an unknown error. */
  private store(): R2Bucket {
    return present(this.env.BACKUP_STORE, 'BACKUP_STORE');
  }
  /** Where a snapshot file is written. */
  private key(run: Run, path: string): string {
    return `${present(run.prefix, 'snapshot prefix')}/${path}`;
  }
  private limit(run: Run): number {
    const bytes = run.max_bytes ?? Number(this.env.NATIVE_BACKUP_MAX_BYTES ?? MAX_SNAPSHOT_BYTES);
    if (!Number.isSafeInteger(bytes) || bytes < MIB || bytes > MAX_SNAPSHOT_BYTES) fail('native_backup_snapshot_limit');
    return bytes;
  }
  private adopt(run: Run): void {
    const lease = this.lease();
    run.id = lease.id;
    run.date = lease.created_at.slice(0, 10);
    run.prefix = `snapshots-v2/${run.date}/${run.id}`;
    run.phase = 'waiting';
  }
  private file(path: string): NativeBackupFile | undefined {
    return this.copiedFiles.get(path);
  }
  private workKey(id: string, slot: number): string {
    return `native-work/${id}/${slot % 2}.json`;
  }
  private async loadProgress(run: Run): Promise<void> {
    this.objects = [];
    this.copiedFiles = new Map();
    this.deletions = [];
    this.progressDirty = false;
    if (!run.id || ['commit', 'marker', 'prune', 'cleanup'].includes(run.phase)) return;
    const progress =
      run.work !== undefined ? await this.savedProgress(run.id, run.work) : this.legacyProgress(run, run.id);
    this.objects = progress.objects;
    this.copiedFiles = new Map(progress.files.map((file) => [file.path, file]));
    this.deletions = progress.deletions;
    this.progressDirty =
      run.work === undefined && !!(progress.objects.length || progress.files.length || progress.deletions.length);
  }
  private async savedProgress(id: string, work: number): Promise<Progress> {
    this.spent.subrequests++;
    const saved = await this.store().get(this.workKey(id, work));
    if (!saved) fail('native_backup_checkpoint_missing');
    return JSON.parse(new TextDecoder().decode(await sourceBytes(saved.body))) as Progress;
  }
  /** Finish a snapshot already running on the previous Worker without changing its identity or format. */
  private legacyProgress(run: Run, id: string): Progress {
    const progress: Progress = {
      objects: this.storage.sql
        .exec<{ metadata: string }>('SELECT metadata FROM backup_objects WHERE backup_id=? ORDER BY key', id)
        .toArray()
        .map((row) => JSON.parse(row.metadata) as NativeBackupObject),
      files: this.storage.sql
        .exec<CopyRow>('SELECT * FROM native_backup_copies ORDER BY path')
        .toArray()
        .map((row) => ({
          path: row.path,
          kind: row.kind,
          bytes: row.bytes,
          sha256: row.sha256,
          ...(row.object_key ? { object_key: row.object_key } : {}),
        })),
      deletions: this.storage.sql
        .exec<Deletion>('SELECT id,scope,deleted_at FROM native_backup_deletions ORDER BY id,scope')
        .toArray(),
    };
    if (run.phase === 'journal') {
      // The old per-item SQL upserts could be ahead of its page cursor; re-read this small ledger once.
      progress.deletions = [];
      run.journal_done = false;
    }
    if (run.phase === 'inventory' && progress.objects.length) {
      const lease = this.lease();
      run.inventory_count = progress.objects.length;
      run.inventory_bytes = progress.objects.reduce((sum, object) => sum + object.size, 0);
      run.inventory_cursor = lease.object_cursor;
      if (lease.objects_done) run.phase = 'copy';
    }
    return progress;
  }
  private async checkpoint(run: Run): Promise<void> {
    if (run.id && this.progressDirty) {
      const work = (run.work ?? 0) + 1;
      const body = encode({ objects: this.objects, files: [...this.copiedFiles.values()], deletions: this.deletions });
      if (body.byteLength > SOURCE_LIMIT) fail('native_backup_checkpoint_limit');
      // Two slots keep the current checkpoint intact until its replacement and DO cursor are durable.
      this.spent.subrequests++;
      await this.store().put(this.workKey(run.id, work), body, {
        httpMetadata: { contentType: 'application/json' },
      });
      run.work = work;
    }
    this.save(run);
    this.progressDirty = false;
    if (run.op_run_id && ['complete', 'failed'].includes(run.phase)) {
      const succeeded = run.phase === 'complete';
      this.manualEnded?.({
        opRunID: run.op_run_id,
        succeeded,
        error: succeeded ? null : run.error,
        files: succeeded ? (run.marker?.object_count ?? null) : null,
        bytes: succeeded ? (run.marker?.size_bytes ?? null) : null,
      });
    }
    if (run.id && ['complete', 'failed'].includes(run.phase)) {
      // A named bucket, so the backup cleanup audit (test_backup_cleanups.py) still finds this delete.
      const store = this.store();
      await store.delete([this.workKey(run.id, 0), this.workKey(run.id, 1)]);
    }
  }
  /** An export of the snapshot coordinator: its bytes as copied, and its JSON. */
  private async exported(run: Run, path: string): Promise<{ bytes: Uint8Array; value: unknown }> {
    const id = this.ready(run);
    const response = await this.backup.fetch(
      new Request(`https://coordinator/backup/${path}${path.includes('?') ? '&' : '?'}backup_id=${id}`),
      'native',
    );
    // An export makes at most one call: a D1 query for the database, an R2 list for the objects.
    this.spent.subrequests++;
    if (path.startsWith('database')) this.spent.queries++;
    if (!response?.ok) fail('native_backup_export_failed');
    const bytes = await sourceBytes(response.body);
    this.ready(run);
    try {
      return { bytes, value: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) };
    } catch {
      return fail('native_backup_export_invalid');
    }
  }
  /** `queued` are new files of the same copy group, not yet recorded. */
  private checkNewFile(run: Run, bytes: number, queued = { files: 0, bytes: 0 }): void {
    if ((run.files ?? 0) + queued.files + 1 >= MAX_FILES) fail('native_backup_file_limit'); // Reserve the final manifest.
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > SOURCE_LIMIT ||
      (run.bytes ?? 0) + queued.bytes + bytes > this.limit(run)
    )
      fail('native_backup_snapshot_limit');
  }
  private register(run: Run, file: NativeBackupFile): void {
    this.ready(run);
    this.copiedFiles.set(file.path, file);
    this.progressDirty = true;
    run.files = (run.files ?? 0) + 1;
    run.bytes = (run.bytes ?? 0) + file.bytes;
  }
  private async readback(key: string, bytes: number, expected: string): Promise<void> {
    const object = await this.store().get(key);
    if (!object || object.size !== bytes) fail('native_backup_readback_failed');
    const checked = await sha256Stream(r2Bytes(object));
    if (checked.bytes !== bytes || checked.sha256 !== expected) fail('native_backup_readback_failed');
  }
  private async copyBytes(run: Run, path: string, kind: NativeBackupFile['kind'], bytes: Uint8Array): Promise<number> {
    const id = this.ready(run);
    const checksum = await sha256Bytes(bytes),
      existing = this.file(path);
    if (existing) {
      if (existing.bytes !== bytes.byteLength || existing.sha256 !== checksum || existing.kind !== kind)
        fail('native_backup_source_changed');
      return 0;
    }
    this.checkNewFile(run, bytes.byteLength);
    const key = this.key(run, path);
    this.spent.subrequests += 2;
    await this.store().put(key, bytes, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { backup_id: id, sha256: checksum },
    });
    await this.readback(key, bytes.byteLength, checksum);
    this.register(run, { path, kind, bytes: bytes.byteLength, sha256: checksum });
    return bytes.byteLength;
  }
  /** Copies the next objects at once, as many as the tick's byte budget lets start. The cursor passes the group
   * only after every copy in it is recorded, so a failure or a restart cannot leave an object behind it uncopied. */
  private async copyGroup(run: Run, sources: NativeBackupObject[]): Promise<number> {
    this.ready(run);
    const copies: { source: NativeBackupObject; path: string }[] = [],
      queued = { files: 0, bytes: 0 };
    let cursor = run.object_cursor;
    for (const source of sources) {
      // As when copying one by one: another copy starts only while the tick is below its bytes.
      if (copies.length && this.spent.bytes + queued.bytes >= TICK_BYTES) break;
      const path = `objects/${await sha256Bytes(new TextEncoder().encode(source.key))}.bin`,
        existing = this.file(path);
      if (existing) {
        if (existing.bytes !== source.size || existing.object_key !== source.key) fail('native_backup_source_changed');
      } else {
        this.checkNewFile(run, source.size, queued);
        copies.push({ source, path });
        queued.files++;
        queued.bytes += source.size;
      }
      cursor = source.key;
    }
    // Every copy settles before the group's outcome, so none runs on after a failure has ended the tick.
    const results = await Promise.allSettled(copies.map((copy) => this.copyObject(run, copy.source, copy.path)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    run.object_cursor = cursor;
    return queued.bytes;
  }
  private async copyObject(run: Run, source: NativeBackupObject, path: string): Promise<void> {
    const id = this.ready(run);
    this.spent.subrequests += 4;
    // The first streaming read obtains a full SHA for metadata. The second uses
    // the same frozen ETag and an exact-length stream. Neither buffers the mail.
    const first = await this.env.MAIL_STORE.get(source.key, { onlyIf: { etagMatches: source.etag } });
    if (!first || !('body' in first) || first.size !== source.size) fail('native_backup_source_changed');
    const checksum = await sha256Stream(r2Bytes(first));
    if (checksum.bytes !== source.size) fail('native_backup_source_changed');
    this.ready(run);
    const second = await this.env.MAIL_STORE.get(source.key, { onlyIf: { etagMatches: source.etag } });
    if (!second || !('body' in second) || second.size !== source.size) fail('native_backup_source_changed');
    const key = this.key(run, path),
      fixed = new FixedLengthStream(source.size);
    const pipe = r2Bytes(second).pipeTo(fixed.writable);
    pipe.catch(() => {});
    try {
      await this.store().put(key, fixed.readable, {
        httpMetadata: { contentType: 'application/octet-stream' },
        customMetadata: { backup_id: id, sha256: checksum.sha256 },
      });
      await pipe;
    } catch (error) {
      await fixed.readable.cancel().catch(() => {});
      throw error;
    }
    await this.readback(key, source.size, checksum.sha256);
    this.register(run, { path, kind: 'object', bytes: source.size, sha256: checksum.sha256, object_key: source.key });
  }
  private async reference(key: unknown, kind: string): Promise<NativeBackupFile> {
    if (typeof key !== 'string' || !key) return fail(`native_backup_${kind}_reference_missing`);
    const path = `objects/${await sha256Bytes(new TextEncoder().encode(key))}.bin`,
      file = this.file(path);
    if (!file || file.object_key !== key) return fail(`native_backup_${kind}_reference_missing`);
    return file;
  }
  private async validate(run: Run): Promise<boolean> {
    this.spent.subrequests++;
    this.spent.queries++;
    if (run.validation_table === 'messages') {
      await this.validateMessages(run);
      return false;
    }
    return await this.validateDeliveries(run);
  }
  private async validateMessages(run: Run): Promise<void> {
    const rows = (
      await this.env.DB.prepare(
        `SELECT rowid AS cursor,id,content_deleted_at,raw_expired_at,origin,raw_key,parsed_key,parse_state
        FROM messages WHERE rowid>? ORDER BY rowid LIMIT 10`,
      )
        .bind(run.validation_cursor ?? 0)
        .all<MessageRefs>()
    ).results;
    for (const message of rows) {
      if (!message.content_deleted_at) await this.messageReferences(run, message);
      run.validation_cursor = message.cursor;
    }
    if (rows.length < 10) {
      run.validation_table = 'deliveries';
      run.validation_cursor = 0;
    }
  }
  /** A message's raw file and parsed file, unless expired or never stored, are in the snapshot. */
  private async messageReferences(run: Run, message: MessageRefs): Promise<void> {
    if (!message.raw_expired_at && (message.origin !== 'synthetic_test' || message.raw_key))
      await this.reference(message.raw_key, 'raw');
    if (message.parsed_key || message.parse_state === 'ready')
      await this.parsedReference(run, await this.reference(message.parsed_key, 'parsed'));
  }
  /** The copied parsed file reads back whole, and every attachment it stores is in the snapshot too. */
  private async parsedReference(run: Run, file: NativeBackupFile): Promise<void> {
    // Read back like a copy: one R2 call, and its bytes count toward the tick's.
    this.spent.subrequests++;
    this.spent.bytes += file.bytes;
    const saved = await this.store().get(this.key(run, file.path));
    if (!saved || saved.size !== file.bytes) fail('native_backup_parsed_reference_invalid');
    const bytes = await sourceBytes(saved.body);
    if ((await sha256Bytes(bytes)) !== file.sha256) fail('native_backup_parsed_reference_invalid');
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      return fail('native_backup_parsed_reference_invalid');
    }
    const attachments: unknown = isObject(parsed) ? parsed.attachments : undefined;
    if (!Array.isArray(attachments)) fail('native_backup_parsed_reference_invalid');
    const list: unknown[] = attachments;
    for (const attachment of list) {
      if (!isObject(attachment)) fail('native_backup_attachment_reference_invalid');
      if (attachment.storage_status !== 'omitted') await this.reference(attachment.r2_key, 'attachment');
    }
  }
  private async validateDeliveries(run: Run): Promise<boolean> {
    const rows = (
      await this.env.DB.prepare(
        `SELECT d.rowid AS cursor,d.*,m.id AS live_message_id,m.content_deleted_at
      FROM deliveries d LEFT JOIN messages m ON m.id=d.message_id WHERE d.rowid>? ORDER BY d.rowid LIMIT 100`,
      )
        .bind(run.validation_cursor ?? 0)
        .all<DeliveryRefs>()
    ).results;
    const emptyHash = await sha256Bytes(new Uint8Array());
    for (const delivery of rows) {
      if (!delivery.live_message_id) fail('native_backup_delivery_message_missing');
      if (!delivery.content_deleted_at) await this.payloadReference(delivery, emptyHash);
      run.validation_cursor = delivery.cursor;
    }
    return rows.length < 100;
  }
  /** A delivery's payload is in the snapshot, except when it never stored one: it failed as it was created, and the
   * owner may have cancelled it since. */
  private async payloadReference(delivery: DeliveryRefs, emptyHash: string): Promise<void> {
    const { state, last_error } = delivery;
    if (
      delivery.payload_key === null &&
      ((state === 'failed' && (last_error === 'invalid_payload' || last_error === 'message_needs_review')) ||
        (state === 'cancelled' && last_error === 'cancelled_by_owner'))
    ) {
      if (delivery.payload_size_bytes !== 0 || delivery.payload_sha256 !== emptyHash)
        fail('native_backup_payload_reference_missing');
      return;
    }
    const file = await this.reference(delivery.payload_key, 'payload');
    if (file.bytes !== delivery.payload_size_bytes || file.sha256 !== delivery.payload_sha256)
      fail('native_backup_payload_reference_mismatch');
  }
  private async writeManifest(run: Run): Promise<void> {
    const id = this.ready(run);
    const lease = this.lease(),
      files: NativeBackupFile[] = [];
    let budget = 0;
    for (const file of [...this.copiedFiles.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      budget += encode(file).byteLength;
      if (budget > MANIFEST_LIMIT - 4096) fail('native_backup_manifest_limit');
      files.push(file);
    }
    if (files.length !== run.files || files.reduce((sum, file) => sum + file.bytes, 0) !== run.bytes)
      fail('native_backup_checkpoint_invalid');
    const manifest: NativeBackupManifest = {
      version: 2,
      format: 'mailhero.native-backup.v2',
      encrypted: false,
      backup_id: id,
      created_at: lease.created_at,
      cut_at: present(lease.cut_at, 'cut time'),
      cut_seq: present(lease.cut_seq, 'cut sequence'),
      build_sha: this.env.BUILD_SHA ?? null,
      source_manifest_sha256: present(run.source_hash, 'source manifest hash'),
      credential_key_included: false,
      files,
    };
    const bytes = encode(manifest),
      checksum = await sha256Bytes(bytes);
    if (bytes.byteLength > MANIFEST_LIMIT || (run.bytes ?? 0) + bytes.byteLength > this.limit(run))
      fail('native_backup_manifest_limit');
    const key = this.key(run, 'manifest.json');
    await this.store().put(key, bytes, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { backup_id: id, sha256: checksum, manifest_sha256: checksum },
    });
    await this.readback(key, bytes.byteLength, checksum);
    this.ready(run);
    run.marker = {
      version: 2,
      backup_id: id,
      key,
      sha256: checksum,
      manifest_sha256: checksum,
      created_at: lease.created_at,
      verified_at: new Date().toISOString(),
      size_bytes: (run.bytes ?? 0) + bytes.byteLength,
      object_count: files.length + 1,
      proof: 'native_readback_verified',
    };
    run.phase = 'commit';
  }
  /** One step of the current phase; `stop` ends the tick after it. */
  private async step(run: Run): Promise<StepResult> {
    switch (run.phase) {
      case 'begin':
        return await this.beginStep(run);
      case 'waiting':
        return await this.waitingStep(run);
      case 'export':
        return { bytes: await this.exportStep(run) };
      case 'inventory':
        await this.inventoryStep(run);
        return { bytes: 0 };
      case 'copy':
        return { bytes: await this.copyStep(run) };
      case 'journal':
        return { bytes: await this.journalStep(run) };
      case 'validate':
        this.ready(run);
        if (await this.validate(run)) run.phase = 'manifest';
        this.ready(run);
        return { bytes: 0 };
      case 'manifest':
        await this.writeManifest(run);
        return { bytes: 0, stop: true };
      case 'commit':
        await this.backup.commitNativeVerified(
          present(run.marker, 'marker'),
          present(run.source_hash, 'source manifest hash'),
        );
        run.phase = 'marker';
        return { bytes: 0 };
      case 'marker':
        await writeNativeVerifiedMarker(this.env, present(run.marker, 'marker'), !!run.op_run_id);
        await this.backup.finalizeNativeMarker(present(run.id, 'backup id'));
        run.phase = 'prune';
        return { bytes: 0 };
      case 'prune':
        await this.pruneStep(run);
        return { bytes: 0, stop: true };
      case 'cleanup':
        await this.cleanupStep(run);
        return { bytes: 0, stop: true };
      case 'idle':
      case 'complete':
      case 'failed':
        return { bytes: 0 };
    }
  }
  private async beginStep(run: Run): Promise<StepResult> {
    if (!this.env.BACKUP_STORE) fail('native_backup_store_unconfigured');
    run.max_bytes ??= this.limit(run);
    if (this.backup.paused()) {
      if (!run.id && this.backup.current()?.executor === 'native') this.adopt(run);
      else run.next_at = Date.now() + 60_000;
      return { bytes: 0, stop: true };
    }
    await this.backup.beginNative();
    this.adopt(run);
    return { bytes: 0 };
  }
  private async waitingStep(run: Run): Promise<StepResult> {
    await this.backup.progress();
    if (run.id !== undefined && this.backup.nativeReady(run.id)) {
      await reserveNativeBackup(this.env, run.id, present(run.date, 'snapshot date'), this.limit(run));
      run.phase = 'export';
      run.section = 'control';
    } else if (!this.backup.paused()) fail('native_backup_lease_expired');
    return { bytes: 0, stop: true };
  }
  /** Copies the next export (control, schema, then each table page in turn); returns the bytes copied. */
  private async exportStep(run: Run): Promise<number> {
    if (run.section === 'control') {
      const data = await this.exported(run, 'control');
      const bytes = await this.copyBytes(run, 'control.json', 'control', data.bytes);
      run.section = 'schema';
      return bytes;
    }
    if (run.section === 'schema') {
      const data = await this.exported(run, 'database-schema');
      const bytes = await this.copyBytes(run, 'database-schema.json', 'schema', data.bytes);
      run.tables = (data.value as SchemaExport).tables;
      run.table_index = 0;
      run.offset = 0;
      run.section = 'table';
      return bytes;
    }
    const table = run.tables?.[run.table_index ?? 0],
      offset = run.offset ?? 0;
    if (!table) {
      run.phase = 'inventory';
      return 0;
    }
    const data = await this.exported(run, `database?table=${encodeURIComponent(table)}&offset=${offset}`);
    const bytes = await this.copyBytes(run, `database/${table}/${offset}.json`, 'database', data.bytes);
    const page = data.value as TableExport;
    if (page.next_offset === null) {
      run.table_index = (run.table_index ?? 0) + 1;
      run.offset = 0;
    } else run.offset = page.next_offset;
    return bytes;
  }
  private async inventoryStep(run: Run): Promise<void> {
    const data = await this.exported(
      run,
      `objects${run.inventory_cursor ? `?cursor=${encodeURIComponent(run.inventory_cursor)}` : ''}`,
    );
    const page = data.value as ObjectsExport,
      objects = page.objects;
    this.objects.push(...objects);
    this.progressDirty = true;
    run.inventory_cursor = page.next_cursor;
    const count = (run.inventory_count ?? 0) + objects.length,
      bytes = (run.inventory_bytes ?? 0) + objects.reduce((sum, object) => sum + object.size, 0);
    run.inventory_count = count;
    run.inventory_bytes = bytes;
    if (count + (run.files ?? 0) + 3 > MAX_FILES || bytes + (run.bytes ?? 0) + 2 * MANIFEST_LIMIT > this.limit(run))
      fail('native_backup_snapshot_limit');
    if (page.complete) run.phase = 'copy';
  }
  /** Copies the next object group, then the source manifest once every object is copied; returns the bytes copied. */
  private async copyStep(run: Run): Promise<number> {
    const sources = this.objects.filter((object) => object.key > (run.object_cursor ?? '')).slice(0, COPY_GROUP);
    if (sources.length) return await this.copyGroup(run, sources);
    const source = await this.backup.prepareNativeManifest(this.objects),
      body = encode(source.manifest);
    if ((await sha256Bytes(body)) !== source.manifest_sha256) fail('native_backup_manifest_changed');
    run.source_hash = source.manifest_sha256;
    const bytes = await this.copyBytes(run, 'source-manifest.json', 'source_manifest', body);
    run.phase = 'journal';
    return bytes;
  }
  /** Reads the next deletion-journal page, then copies the whole journal once read; returns the bytes copied. */
  private async journalStep(run: Run): Promise<number> {
    this.ready(run);
    if (!run.journal_done) {
      await this.journalPage(run);
      return 0;
    }
    const body = encode({
      version: 1,
      fetched_at: this.lease().cut_at,
      items: [...this.deletions].sort((a, b) => a.id.localeCompare(b.id) || a.scope.localeCompare(b.scope)),
    });
    if (body.byteLength > MANIFEST_LIMIT) fail('native_backup_deletion_journal_limit');
    run.journal_old = oldDeletions(this.deletions, present(run.date, 'snapshot date')).length;
    const bytes = await this.copyBytes(run, 'snapshot-deletions.json', 'deletions', body);
    run.phase = 'validate';
    run.validation_table = 'messages';
    run.validation_cursor = 0;
    return bytes;
  }
  /** The entries read so far are saved with the run and end where the next page starts. */
  private async journalPage(run: Run): Promise<void> {
    const page = await journalPage(this.store(), this.deletions.at(-1), !!run.journal_short);
    this.spent.subrequests += 1 + page.reads;
    this.deletions.push(...page.items);
    this.progressDirty ||= page.items.length > 0;
    if (this.deletions.length > MAX_JOURNAL_ENTRIES) fail('native_backup_deletion_journal_limit');
    run.journal_short = page.reads > 0;
    run.journal_done = page.done;
  }
  private async pruneStep(run: Run): Promise<void> {
    if (!run.rotated) {
      const result = await pruneNativeBackupsStep(this.env, present(run.id, 'backup id'), run.prune_cursor);
      run.prune_cursor = result.cursor;
      run.rotated = result.done;
    }
    if (run.rotated && (await this.archiveStep(run))) {
      this.clearCopies();
      run.phase = 'complete';
      run.error = null;
    }
  }
  /** Moves the next old journal entries this snapshot holds into the archive; true once none is left. The snapshot is
   * complete by now, so a failure ends it too: the next one finds the same entries. */
  private async archiveStep(run: Run): Promise<boolean> {
    const { id, work, date, journal_old: total = 0, journal_archived: from = 0 } = run;
    if (from >= total || id === undefined || work === undefined || date === undefined) return true;
    try {
      const { deletions } = await this.savedProgress(id, work);
      const items = oldDeletions(deletions, date).slice(from, from + ARCHIVE_BATCH);
      await archiveDeletions(this.store(), `${date}/${id}-${String(from)}`, items);
      const next = from + items.length;
      run.journal_archived = next;
      return items.length === 0 || next >= total;
    } catch {
      console.log(JSON.stringify({ deletion_journal: { code: 'archive_failed', entries: total - from } }));
      return true;
    }
  }
  private async cleanupStep(run: Run): Promise<void> {
    if (!run.id || (await abandonNativeBackupStep(this.env, run.id, present(run.date, 'snapshot date')))) {
      this.clearCopies();
      run.phase = 'failed';
    }
  }
  /** Whether another step fits in this tick's time, bytes, subrequests and queries. */
  private hasBudget(started: number): boolean {
    return (
      this.spent.bytes < TICK_BYTES &&
      this.spent.subrequests + STEP_SUBREQUESTS <= TICK_SUBREQUESTS &&
      this.spent.queries < TICK_QUERIES &&
      Date.now() - started < TICK_MS
    );
  }
  private async runSteps(run: Run): Promise<void> {
    this.spent = { bytes: 0, subrequests: 0, queries: 0 };
    await this.loadProgress(run);
    const started = Date.now();
    while (this.hasBudget(started)) {
      run.next_at = Date.now() + 1000;
      const result = await this.step(run);
      this.spent.bytes += result.bytes;
      if (result.stop || !this.active(run) || run.next_at > Date.now() + 1000) break;
    }
  }
  /** After a failed step: retry the completion or the stage while the lease allows it; otherwise cancel the lease
   * and clean up what was written (or fail at once when nothing was reserved). */
  private async recover(run: Run, error: unknown): Promise<void> {
    const known = error instanceof Error && /^native_backup_[a-z_]{1,64}$/.test(error.message),
      code = known ? error.message : 'native_backup_failed';
    const lease = this.backup.current();
    if (!run.id && run.phase === 'begin' && lease?.executor === 'native' && this.backup.paused()) this.adopt(run);
    const ours = lease !== null && lease.id === run.id;
    if (ours && lease.state === 'remote_verified' && lease.verification === 'native_readback_verified') {
      run.next_at = Date.now() + 60_000;
      run.error = 'native_backup_completion_retry';
    } else if (!known && ours && this.backup.paused() && lease.expires_at > Date.now() + 30_000) {
      run.next_at = Date.now() + 30_000;
      run.error = 'native_backup_stage_retry';
    } else await this.abandon(run, code, known);
  }
  /** Cancels the run's lease and moves it to cleanup (or to failed when nothing was reserved); a known failure
   * other than an expired lease waits for the owner. */
  private async abandon(run: Run, code: string, known: boolean): Promise<void> {
    if (run.id) await this.backup.cancelNative(run.id).catch(() => undefined);
    run.error = code;
    run.phase = run.id ? 'cleanup' : 'failed';
    run.manual_required ||= known && code !== 'native_backup_lease_expired';
    run.next_at = Date.now() + 60_000;
  }
  /** One Alarm's steps of a running snapshot. Only an unsaved checkpoint is thrown: the steps are then done again. */
  private async advance(run: Run): Promise<void> {
    try {
      await this.storage.setAlarm(Date.now() + 60_000);
      await this.runSteps(run);
    } catch (error) {
      await this.recover(run, error);
    }
    await this.checkpoint(run);
  }
  /** One look's work for a scheduled time. A complete snapshot the owner requested since then counts as its own. */
  private async scheduled(slot: Slot): Promise<JobProgress> {
    let run = this.read();
    const ended = run.slot === slot.at && run.try === slot.tries;
    if (!this.active(run) && !ended) {
      const since = run.phase === 'complete' && !run.op_run_id && Date.parse(run.marker?.verified_at ?? '') >= slot.at;
      if (since) return outcome(run);
      if (slot.tries > SLOT_TRIES) return { failed: run.error ?? 'native_backup_failed' };
      this.clearCopies();
      run = { phase: 'begin', next_at: Date.now(), error: null, files: 0, bytes: 0, slot: slot.at, try: slot.tries };
      this.save(run);
    }
    try {
      if (this.active(run)) await this.advance(run);
    } catch {
      return { next: Date.now() + CHECKPOINT_RETRY_MS };
    }
    return this.active(run) ? { next: run.next_at } : outcome(run);
  }
  /** The Alarm's turn: a step of the running snapshot, or a look at the schedule. Answers whether it had work. */
  async tick(now = Date.now()): Promise<boolean> {
    const wake = this.nextWake();
    if (wake === null || wake > now || this.env.MAINTENANCE_MODE === 'true') return false;
    const run = this.read();
    if (this.unscheduled(run)) await this.advance(run);
    else await this.job().look(now, (slot) => this.scheduled(slot));
    return true;
  }
}

/** An export or a stored object this backup wrote; more than SOURCE_LIMIT is not one. */
async function sourceBytes(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  return (await readCapped(stream, SOURCE_LIMIT)) ?? fail('native_backup_source_limit');
}

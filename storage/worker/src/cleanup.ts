/**
 * Manifest cleanup (README "Manifest cleanup"): the only way Storage removes an object, and never by age. A deletion
 * manifest at `.storage-cleanup/<manifest id>.json` in the namespace names the objects a rule found unreachable from
 * the considered roots, the pointers (in any namespace) it started from. Only the namespaces under rolling retention
 * (BACKUP_ROLLING_RETENTION) have one, by rule and with no approval per run (owner 2026-12-14): Storage writes and
 * starts the plan of a second copy and of the code backup itself (copy-retention.ts, code-retention.ts), Mail Hero
 * starts its own through BackupObjects `retire` and the KV store through its batch commit. An application's namespace
 * the owner switched cleanup on for in the console takes the plans its own key creates (committedPlan), each only for
 * objects in the folder its first root, the copy's pointer, lies in, under one of the backup folders (outsideCopy):
 * everything else the application keeps there is out of a plan's reach. StorageState's Alarm then runs one bounded step
 * at a time (schedule.ts):
 *
 *   reading   the manifest, checked against its closed schema and bounds (MAX_ENTRIES, MAX_MANIFEST_BYTES, ...)
 *   checking  every considered root still has its stated revision; every entry still has its stated revision, size and
 *             hash, lies in the manifest's namespace outside the reserved prefixes and is not itself a root. Any
 *             difference fails the run with nothing moved.
 *   moving    each step checks the roots again, then moves its entries into the namespace's private trash,
 *             `.storage-trash/<manifest id>/<key>` (a create-only Dropbox move: never autorenamed, never over an object).
 *             A move has no revision precondition, so what it moved is checked against the entry too. A root or entry
 *             that changed undoes the moves made so far (undoing) and fails the run.
 *   trashed   the batch waits GRACE_MS; until then `restore_trash` (T2, on Home only) moves it back (restoring). That
 *             switches the namespace's cleanup off, and no plan starts there until the owner switches it on (`paused`):
 *             the next one would retire the same objects again.
 *   purging   after the grace period, while the namespace's cleanup is still switched on, each entry is deleted at
 *             exactly its trashed revision, and its bytes leave the namespace's quota total. Switched off, the purge
 *             pauses: the batch waits in the trash (a purging one goes back to trashed) until the owner switches it on.
 *
 * Every entry and step is recorded in StorageState's SQLite (`cleanup_batches`, `cleanup_entries`). Entries left in
 * the trash by an undo or a restore that could not finish (an object back at its key, say) are held and never purged.
 * Paths are built only under `/namespaces/<namespace>/`: Recall's archive and anything outside Storage's App folder are
 * never touched. One batch runs at a time. Logs carry codes and counts only.
 */
import { readCapped } from '@ziyixi/proto/read-capped';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { ObjectMetadataSchema } from '@ziyixi/proto/storage/objects/v1/objects_pb';
import { ClientSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { formatMatches } from '@ziyixi/proto/wire-json';
import { inTime, type Dropbox } from './dropbox.ts';
import type { Progress } from './op-runs.ts';
import { readJson } from './errors.ts';
import { objectKey, providerPath } from './keys.ts';
import { objectMetadata } from './objects.ts';
import type { Quota } from './quota.ts';

const DAY = 86_400_000;
export const MANIFEST_FORMAT = 'storage-cleanup-v1';
/** Where an app publishes its manifests, and where Storage keeps its trash, inside the app's namespace. */
export const MANIFEST_PREFIX = '.storage-cleanup/';
export const TRASH_PREFIX = '.storage-trash/';
/** A manifest's bounds: its JSON, its considered roots, its entries and their bytes together. */
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_ROOTS = 8;
export const MAX_ENTRIES = 1000;
export const MAX_ENTRY_BYTES = 100 * 10 ** 9;
/** How long a trashed batch waits before its objects are deleted. */
export const GRACE_MS = 14 * DAY;
/**
 * Calls a step makes: the roots (at most 8) and 40 entry reads while checking; the roots and 12 entries (a read, a move
 * and on a repeat one more read) while moving; 40 moves while restoring, and two reads more for each that Dropbox
 * refuses; 40 deletes while purging. Workers Paid allows an invocation far more.
 */
export const CHECKS_PER_STEP = 40;
export const MOVES_PER_STEP = 12;
export const RESTORES_PER_STEP = 40;
export const PURGES_PER_STEP = 40;
export const STEP_MS = 1000;
export const RETRY_MS = 30_000;
export const MAX_ERRORS = 5;
/** A purge that keeps failing waits this long before it tries again. */
export const PURGE_RETRY_MS = DAY;
/** Entry rows of a finished batch are kept this long; the batch's own row 180 days. */
const ENTRY_RETENTION_MS = 30 * DAY;
const BATCH_RETENTION_MS = 180 * DAY;
const MANIFEST_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;
/** The namespaces whose cleanup the owner has switched on (quota.ts): only their trashed batches are purged. */
const CLEANUP_ON = 'SELECT namespace FROM namespaces WHERE cleanup = 1';
/** A trashed batch a purge may take, as SQL on cleanup_batches. */
const PURGEABLE = `phase = 'trashed' AND namespace IN (${CLEANUP_ON})`;
/** A batch the owner moved back whose namespace's cleanup is still off, as SQL on cleanup_batches. */
const RESTING = `restore_run <> '' AND namespace NOT IN (${CLEANUP_ON})`;
/** A batch that runs, waits in the trash, holds files there or rests its namespace, as SQL on cleanup_batches. */
const OPEN = `(phase NOT IN ('restored', 'purged', 'failed') OR (${RESTING}))`;
/** The finished batches the console is told of beside the open ones. */
const FINISHED_SHOWN = 32;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type Phase =
  | 'reading'
  | 'checking'
  | 'moving'
  | 'undoing'
  | 'trashed'
  | 'restoring'
  | 'restored'
  | 'purging'
  | 'purged'
  | 'failed'
  | 'held';
/** The phases a batch runs steps in; one batch at a time is in one of them. */
export const ACTIVE_PHASES: readonly Phase[] = ['reading', 'checking', 'moving', 'undoing', 'restoring', 'purging'];

export interface Root {
  readonly namespace: string;
  readonly key: string;
  readonly revision: string;
}
export interface Entry {
  readonly key: string;
  readonly revision: string;
  readonly size_bytes: number;
  readonly content_hash: string;
}
export interface Manifest {
  readonly format: string;
  readonly manifest_id: string;
  readonly namespace: string;
  readonly created_at: string;
  readonly roots: readonly Root[];
  readonly entries: readonly Entry[];
}

export interface BatchRow extends Record<string, SqlStorageValue> {
  namespace: string;
  manifest_id: string;
  run_id: string;
  phase: Phase;
  /** Milliseconds, like every time here. */
  created_at: number;
  next_at: number;
  errors: number;
  /** JSON of the manifest's roots. */
  roots: string;
  entry_count: number;
  total_bytes: number;
  /** The next entry position the checking or moving phase reads. */
  cursor: number;
  moved: number;
  restored: number;
  purged: number;
  conflicts: number;
  trashed_at: number;
  purge_after: number;
  finished_at: number;
  /** Why the cleanup failed (or was undone); empty otherwise. */
  code: string;
  /** The restore_trash run, and why it could not finish; empty without one. */
  restore_run: string;
  restore_code: string;
}

export interface EntryRow extends Entry, Record<string, SqlStorageValue> {
  namespace: string;
  manifest_id: string;
  position: number;
  state: 'listed' | 'trashed' | 'restored' | 'held' | 'purged';
  trash_revision: string;
}

export function manifestKey(manifestId: string): string {
  return MANIFEST_PREFIX + manifestId + '.json';
}
const MANIFEST_KEY = /^\.storage-cleanup\/([a-z0-9][a-z0-9-]{7,63})\.json$/;
/** The manifest id of the plan a content PUT names in its `key`; null for every other object. */
export function committedPlan(url: string): string | null {
  return MANIFEST_KEY.exec(new URL(url).searchParams.get('key') ?? '')?.[1] ?? null;
}
/** The run id of a batch an application's own key started (state.ts). */
export const APP_PLAN = 'app-plan';
/** The top folders for an application's own backups; its plans reach nothing beside them. */
const BACKUP_FOLDER = /^(?:backups|copies|local-backups)\//;
/**
 * Whether an application's plan names an object outside the folder its first root lies in, or that root is no pointer of
 * a backup in this namespace.
 */
export function outsideCopy(manifest: Manifest): boolean {
  const pointer = manifest.roots[0];
  if (pointer?.namespace !== manifest.namespace || !BACKUP_FOLDER.test(pointer.key)) return true;
  const folder = pointer.key.slice(0, pointer.key.lastIndexOf('/') + 1);
  return manifest.entries.some((entry) => !entry.key.startsWith(folder));
}
export function trashKey(manifestId: string, key: string): string {
  return TRASH_PREFIX + manifestId + '/' + key;
}

/** A cleanup or restore target, `<namespace>:<manifest id>`; null when it is not one. */
export function parseTarget(
  target: string | undefined,
): { readonly namespace: string; readonly manifestId: string } | null {
  if (target === undefined) return null;
  const at = target.indexOf(':');
  const namespace = target.slice(0, at),
    manifestId = target.slice(at + 1);
  if (at < 1 || !formatMatches(ClientSchema.file, 'Namespace', namespace) || !MANIFEST_ID.test(manifestId)) return null;
  return { namespace, manifestId };
}

const reserved = (key: string) =>
  [MANIFEST_PREFIX, TRASH_PREFIX].some((prefix) => key.toLowerCase().startsWith(prefix));
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function validKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 1024) return false;
  try {
    objectKey(value);
    return true;
  } catch {
    return false;
  }
}
const validRevision = (value: unknown): value is string =>
  typeof value === 'string' && formatMatches(ObjectMetadataSchema.file, 'Revision', value);

/** The manifest's own fields: its format, the run's manifest id and namespace, and a real creation time. */
function validHeader(value: Record<string, unknown>, namespace: string, manifestId: string): boolean {
  return (
    value.format === MANIFEST_FORMAT &&
    value.manifest_id === manifestId &&
    value.namespace === namespace &&
    typeof value.created_at === 'string' &&
    TIMESTAMP.test(value.created_at) &&
    !Number.isNaN(Date.parse(value.created_at))
  );
}
/** A considered root: exactly a namespace, a key and a revision, each valid. */
function validRoot(root: unknown): boolean {
  return (
    exact(root, ['namespace', 'key', 'revision']) &&
    typeof root.namespace === 'string' &&
    formatMatches(ClientSchema.file, 'Namespace', root.namespace) &&
    validKey(root.key) &&
    validRevision(root.revision)
  );
}
/** An entry: exactly a key, a revision, a size and a content hash, each valid. */
function validEntry(entry: unknown): entry is Record<string, unknown> & { key: string; size_bytes: number } {
  return (
    exact(entry, ['key', 'revision', 'size_bytes', 'content_hash']) &&
    validKey(entry.key) &&
    validRevision(entry.revision) &&
    typeof entry.size_bytes === 'number' &&
    Number.isSafeInteger(entry.size_bytes) &&
    entry.size_bytes >= 0 &&
    typeof entry.content_hash === 'string' &&
    formatMatches(ObjectMetadataSchema.file, 'ContentHash', entry.content_hash)
  );
}

/**
 * A manifest read strictly, for the namespace and manifest id the run names: the closed schema, the bounds, every entry
 * outside the reserved prefixes and none a considered root. Answers the manifest or the run's failure code.
 */
export function parseManifest(value: unknown, namespace: string, manifestId: string): Manifest | string {
  if (!exact(value, ['format', 'manifest_id', 'namespace', 'created_at', 'roots', 'entries']))
    return 'manifest_invalid';
  if (!validHeader(value, namespace, manifestId)) return 'manifest_invalid';
  const { roots, entries } = value;
  if (!Array.isArray(roots) || !Array.isArray(entries) || roots.length === 0 || entries.length === 0)
    return 'manifest_invalid';
  if (roots.length > MAX_ROOTS || entries.length > MAX_ENTRIES) return 'manifest_too_large';
  if (!(roots as unknown[]).every(validRoot)) return 'manifest_invalid';
  const keys = new Set<string>();
  let bytes = 0;
  for (const entry of entries as unknown[]) {
    if (!validEntry(entry)) return 'manifest_invalid';
    const lower = entry.key.toLowerCase();
    if (keys.has(lower) || reserved(entry.key)) return 'manifest_invalid';
    keys.add(lower);
    bytes += entry.size_bytes;
  }
  if (bytes > MAX_ENTRY_BYTES) return 'manifest_too_large';
  for (const root of roots as Root[])
    if (root.namespace === namespace && keys.has(root.key.toLowerCase())) return 'entry_is_root';
  return value as unknown as Manifest;
}

/** A refusal of one step: the failure code it ends a phase with. */
class Changed extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ cleanup: fields }));
}

interface Storage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

/** The batches and their entries in StorageState's SQLite, and the steps the Alarm runs. */
export class Cleanup {
  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS cleanup_batches (
      namespace TEXT NOT NULL, manifest_id TEXT NOT NULL, run_id TEXT NOT NULL, phase TEXT NOT NULL, created_at INTEGER NOT NULL,
      next_at INTEGER NOT NULL, errors INTEGER NOT NULL DEFAULT 0, roots TEXT NOT NULL DEFAULT '[]', entry_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0, moved INTEGER NOT NULL DEFAULT 0,
      restored INTEGER NOT NULL DEFAULT 0, purged INTEGER NOT NULL DEFAULT 0, conflicts INTEGER NOT NULL DEFAULT 0,
      trashed_at INTEGER NOT NULL DEFAULT 0, purge_after INTEGER NOT NULL DEFAULT 0, finished_at INTEGER NOT NULL DEFAULT 0,
      code TEXT NOT NULL DEFAULT '', restore_run TEXT NOT NULL DEFAULT '', restore_code TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (namespace, manifest_id)
    ) WITHOUT ROWID`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS cleanup_entries (
      namespace TEXT NOT NULL, manifest_id TEXT NOT NULL, position INTEGER NOT NULL, key TEXT NOT NULL, revision TEXT NOT NULL,
      size_bytes INTEGER NOT NULL, content_hash TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'listed', trash_revision TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (namespace, manifest_id, position)
    ) WITHOUT ROWID`);
  }

  batch(namespace: string, manifestId: string): BatchRow | null {
    return (
      this.storage.sql
        .exec<BatchRow>('SELECT * FROM cleanup_batches WHERE namespace = ? AND manifest_id = ?', namespace, manifestId)
        .toArray()[0] ?? null
    );
  }

  /** Every open batch, since the console tells from them what the trash holds and when it goes, and the newest finished
   * ones; the newest first, at most `limit`. Beyond it the open ones that leave last are left out. */
  batches(limit: number): BatchRow[] {
    const read = (where: string, order: string, most: number) =>
      this.storage.sql
        .exec<BatchRow>(
          `SELECT * FROM cleanup_batches WHERE ${where} ORDER BY created_at ${order}, namespace, manifest_id LIMIT ?`,
          most,
        )
        .toArray();
    return [...read(OPEN, 'ASC', limit - FINISHED_SHOWN), ...read(`NOT ${OPEN}`, 'DESC', FINISHED_SHOWN)].sort(
      (a, b) => b.created_at - a.created_at,
    );
  }

  entries(batch: Pick<BatchRow, 'namespace' | 'manifest_id'>): EntryRow[] {
    return this.storage.sql
      .exec<EntryRow>(
        'SELECT * FROM cleanup_entries WHERE namespace = ? AND manifest_id = ? ORDER BY position',
        batch.namespace,
        batch.manifest_id,
      )
      .toArray();
  }

  /** The batch running steps, if any. */
  active(): BatchRow | null {
    return (
      this.storage.sql
        .exec<BatchRow>(
          `SELECT * FROM cleanup_batches WHERE phase IN (${ACTIVE_PHASES.map(() => '?').join(',')}) LIMIT 1`,
          ...ACTIVE_PHASES,
        )
        .toArray()[0] ?? null
    );
  }

  /** When the Alarm's cleanup job is due: the running batch's next step, else the earliest purge in a namespace whose
   * cleanup is switched on; Infinity without, so a paused purge never wakes the Alarm. */
  due(): number {
    const active = this.active();
    if (active !== null) return active.next_at;
    const next = this.storage.sql
      .exec<{ at: number | null }>(`SELECT min(purge_after) AS at FROM cleanup_batches WHERE ${PURGEABLE}`)
      .one().at;
    return next ?? Infinity;
  }

  /** Whether `namespace` rests after a restore_trash: the owner has not switched its cleanup on again since. */
  paused(namespace: string): boolean {
    return (
      this.storage.sql
        .exec(`SELECT 1 FROM cleanup_batches WHERE namespace = ? AND ${RESTING} LIMIT 1`, namespace)
        .toArray().length > 0
    );
  }

  /** A new batch for a run every refusal let through (state.ts); its first step reads the manifest at once. */
  start(namespace: string, manifestId: string, runId: string, now: number): void {
    this.storage.sql.exec(
      "DELETE FROM cleanup_entries WHERE (namespace, manifest_id) IN (SELECT namespace, manifest_id FROM cleanup_batches WHERE finished_at > 0 AND finished_at < ? AND phase IN ('purged', 'restored', 'failed'))",
      now - ENTRY_RETENTION_MS,
    );
    this.storage.sql.exec(
      `DELETE FROM cleanup_batches WHERE finished_at > 0 AND finished_at < ? AND phase IN ('purged', 'restored', 'failed') AND NOT (${RESTING})`,
      now - BATCH_RETENTION_MS,
    );
    this.storage.sql.exec(
      'INSERT INTO cleanup_batches(namespace, manifest_id, run_id, phase, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?)',
      namespace,
      manifestId,
      runId,
      'reading',
      now,
      now,
    );
  }

  /** restore_trash: moves a trashed (or held) batch back, from its next step on; held entries are tried again. */
  startRestore(batch: BatchRow, runId: string, now: number): void {
    this.storage.sql.exec(
      "UPDATE cleanup_entries SET state = 'trashed' WHERE namespace = ? AND manifest_id = ? AND state = 'held'",
      batch.namespace,
      batch.manifest_id,
    );
    this.update(batch, {
      phase: 'restoring',
      restore_run: runId,
      restore_code: '',
      conflicts: 0,
      errors: 0,
      next_at: now,
    });
  }

  private update(batch: BatchRow, fields: Partial<BatchRow>): void {
    const names = Object.keys(fields);
    this.storage.sql.exec(
      `UPDATE cleanup_batches SET ${names.map((name) => `${name} = ?`).join(', ')} WHERE namespace = ? AND manifest_id = ?`,
      ...names.map((name) => fields[name] as SqlStorageValue),
      batch.namespace,
      batch.manifest_id,
    );
    Object.assign(batch, fields);
  }

  private setEntry(entry: EntryRow, state: EntryRow['state'], trashRevision = entry.trash_revision): void {
    this.storage.sql.exec(
      'UPDATE cleanup_entries SET state = ?, trash_revision = ? WHERE namespace = ? AND manifest_id = ? AND position = ?',
      state,
      trashRevision,
      entry.namespace,
      entry.manifest_id,
      entry.position,
    );
  }

  /** The due batch's next step at `now`, if any; a failure the batch cannot continue past ends its phase (file comment). */
  async step(
    dropbox: Dropbox,
    quota: Pick<Quota, 'add'>,
    now: number,
    requiredRoot?: (namespace: string) => string | undefined,
  ): Promise<void> {
    let batch = this.active();
    if (batch === null) {
      const purge = this.storage.sql
        .exec<BatchRow>(
          `SELECT * FROM cleanup_batches WHERE ${PURGEABLE} AND purge_after <= ? ORDER BY purge_after LIMIT 1`,
          now,
        )
        .toArray()[0];
      if (purge === undefined) return;
      batch = purge;
      this.update(batch, { phase: 'purging', next_at: now, errors: 0 });
    }
    if (batch.next_at > now) return;
    if (
      batch.phase === 'purging' &&
      this.storage.sql.exec(`${CLEANUP_ON} AND namespace = ?`, batch.namespace).toArray().length === 0
    ) {
      // Switched off since the purge began: what is left waits in the trash, and the purge goes on once it is on again.
      log({ paused: batch.purged });
      this.update(batch, { phase: 'trashed', errors: 0 });
      return;
    }
    try {
      switch (batch.phase) {
        case 'reading':
          await this.read(batch, dropbox, now, requiredRoot?.(batch.namespace));
          break;
        case 'checking':
          await this.check(batch, dropbox, now);
          break;
        case 'moving':
          await this.move(batch, dropbox, now);
          break;
        case 'undoing':
        case 'restoring':
          await this.restore(batch, dropbox, now);
          break;
        case 'purging':
          await this.purge(batch, dropbox, quota, now);
          break;
        default:
          return;
      }
    } catch (error) {
      this.stepFailed(batch, error, now);
    }
  }

  /** A failed step: a changed object ends its phase, others retry, and repeated failures move the batch on. */
  private stepFailed(batch: BatchRow, error: unknown, now: number): void {
    if (error instanceof Changed) {
      this.changed(batch, error.code, now);
      return;
    }
    const reason = error instanceof RpcError ? error.reason.toLowerCase() : 'internal';
    const errors = batch.errors + 1;
    log({ error: reason, phase: batch.phase, errors });
    const delay = error instanceof RpcError ? Number(error.headers['retry-after'] ?? 0) * 1000 : 0;
    if (errors < MAX_ERRORS) {
      this.update(batch, { errors, next_at: now + Math.max(RETRY_MS, Math.min(delay, 5 * 60_000)) });
      return;
    }
    if (batch.phase === 'reading' || batch.phase === 'checking') {
      this.update(batch, { phase: 'failed', code: reason, errors, finished_at: now });
      return;
    }
    if (batch.phase === 'moving') {
      this.update(batch, { phase: 'undoing', code: reason, errors: 0, next_at: now + STEP_MS });
      return;
    }
    if (batch.phase === 'undoing') {
      this.update(batch, { phase: 'held', code: 'undo_incomplete', errors, finished_at: now });
      return;
    }
    if (batch.phase === 'restoring') {
      this.update(batch, { phase: 'held', restore_code: 'restore_incomplete', errors, finished_at: now });
      return;
    }
    // A purge that keeps failing waits a day in the trash; nothing is deleted meanwhile.
    this.update(batch, { phase: 'trashed', errors: 0, purge_after: now + PURGE_RETRY_MS });
  }

  /** A root or an entry that changed: fails a run that was not moving yet, and undoes the moves of one that was (one that
   * holds an entry in the trash ends held). */
  private changed(batch: BatchRow, code: string, now: number): void {
    log({ changed: code, phase: batch.phase });
    if (batch.phase === 'moving') this.update(batch, { phase: 'undoing', code, errors: 0, next_at: now + STEP_MS });
    else this.update(batch, { phase: 'failed', code, finished_at: now });
  }

  private async read(batch: BatchRow, dropbox: Dropbox, now: number, requiredRoot?: string): Promise<void> {
    const key = manifestKey(batch.manifest_id);
    let download;
    try {
      download = await dropbox.download(providerPath(batch.namespace, key), null);
    } catch (error) {
      if (error instanceof RpcError && error.reason === 'NOT_FOUND') throw new Changed('manifest_not_found');
      throw error;
    }
    let value: unknown;
    try {
      const size = objectMetadata(download.metadata, batch.namespace, key).sizeBytes;
      if (size > MAX_MANIFEST_BYTES) throw new Changed('manifest_too_large');
      // A line that breaks off or drips is an outage, which the run tries again; only what came whole can be invalid.
      const bytes = await readCapped(inTime(download), MAX_MANIFEST_BYTES);
      value = await readJson(new Response(bytes), MAX_MANIFEST_BYTES);
    } catch (error) {
      await download.response.body?.cancel().catch(() => undefined);
      if (error instanceof Changed) throw error;
      if (error instanceof RpcError && error.reason === 'BAD_REQUEST') throw new Changed('manifest_invalid');
      throw error;
    }
    const manifest = parseManifest(value, batch.namespace, batch.manifest_id);
    if (typeof manifest === 'string') throw new Changed(manifest);
    if (batch.run_id === APP_PLAN && outsideCopy(manifest)) throw new Changed('entry_outside_copy');
    if (
      requiredRoot !== undefined &&
      !manifest.roots.some((root) => root.namespace === batch.namespace && root.key === requiredRoot) &&
      (await this.current(dropbox, batch.namespace, requiredRoot)) !== null
    ) {
      throw new Changed('proven_root_missing');
    }
    this.storage.transactionSync(() => {
      for (const [position, entry] of manifest.entries.entries()) {
        this.storage.sql.exec(
          'INSERT INTO cleanup_entries(namespace, manifest_id, position, key, revision, size_bytes, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
          batch.namespace,
          batch.manifest_id,
          position,
          entry.key,
          entry.revision,
          entry.size_bytes,
          entry.content_hash,
        );
      }
      this.update(batch, {
        phase: 'checking',
        roots: JSON.stringify(manifest.roots),
        entry_count: manifest.entries.length,
        total_bytes: manifest.entries.reduce((sum, entry) => sum + entry.size_bytes, 0),
        cursor: 0,
        errors: 0,
        next_at: now + STEP_MS,
      });
    });
  }

  /** Every considered root still has the revision the manifest states; refuses a changed or absent one. */
  private async checkRoots(batch: BatchRow, dropbox: Dropbox): Promise<void> {
    for (const root of JSON.parse(batch.roots) as Root[]) {
      const current = await this.current(dropbox, root.namespace, root.key);
      if (current?.revision !== root.revision) throw new Changed('root_changed');
    }
  }

  /** The object at `key` in `namespace` as Dropbox has it now; null when absent (a folder there is no object). */
  private async current(
    dropbox: Dropbox,
    namespace: string,
    key: string,
  ): Promise<{ revision: string; sizeBytes: number; contentHash: string } | null> {
    try {
      const value = await dropbox.json('files/get_metadata', {
        path: providerPath(namespace, key),
        include_deleted: false,
      });
      if (value['.tag'] === 'folder') return null;
      return objectMetadata(value, namespace, key);
    } catch (error) {
      if (error instanceof RpcError && error.reason === 'NOT_FOUND') return null;
      throw error;
    }
  }

  /** Whether `object` holds the entry's bytes: its size and content hash. */
  private sameContent(entry: EntryRow, object: { sizeBytes: number; contentHash: string }): boolean {
    return object.sizeBytes === entry.size_bytes && object.contentHash === entry.content_hash;
  }

  private unchanged(
    entry: EntryRow,
    current: { revision: string; sizeBytes: number; contentHash: string } | null,
  ): boolean {
    return current !== null && current.revision === entry.revision && this.sameContent(entry, current);
  }

  private window(batch: BatchRow, size: number): EntryRow[] {
    return this.storage.sql
      .exec<EntryRow>(
        'SELECT * FROM cleanup_entries WHERE namespace = ? AND manifest_id = ? AND position >= ? ORDER BY position LIMIT ?',
        batch.namespace,
        batch.manifest_id,
        batch.cursor,
        size,
      )
      .toArray();
  }

  private async check(batch: BatchRow, dropbox: Dropbox, now: number): Promise<void> {
    await this.checkRoots(batch, dropbox);
    const entries = this.window(batch, CHECKS_PER_STEP);
    for (const entry of entries)
      if (!this.unchanged(entry, await this.current(dropbox, batch.namespace, entry.key)))
        throw new Changed('entry_changed');
    const cursor = batch.cursor + entries.length;
    if (cursor < batch.entry_count) {
      this.update(batch, { cursor, errors: 0, next_at: now + STEP_MS });
      return;
    }
    this.update(batch, { phase: 'moving', cursor: 0, errors: 0, next_at: now + STEP_MS });
  }

  private async move(batch: BatchRow, dropbox: Dropbox, now: number): Promise<void> {
    await this.checkRoots(batch, dropbox);
    for (const entry of this.window(batch, MOVES_PER_STEP)) {
      const trash = trashKey(batch.manifest_id, entry.key);
      if (entry.state !== 'trashed') {
        const current = await this.current(dropbox, batch.namespace, entry.key);
        let trashed: { revision: string; sizeBytes: number; contentHash: string } | null;
        if (this.unchanged(entry, current)) {
          const moved = await dropbox.json('files/move_v2', {
            from_path: providerPath(batch.namespace, entry.key),
            to_path: providerPath(batch.namespace, trash),
            allow_shared_folder: false,
            autorename: false,
            allow_ownership_transfer: false,
          });
          trashed = objectMetadata((moved.metadata ?? {}) as Record<string, unknown>, batch.namespace, trash);
        } else {
          // A step repeated after its move answered: the object is already in the trash, and its key is empty unless it
          // was written again since.
          trashed = await this.current(dropbox, batch.namespace, trash);
          if (trashed === null || !this.sameContent(entry, trashed)) throw new Changed('entry_changed');
          if (current !== null) {
            const held = trashed.revision;
            // It cannot go back: held in the trash, never purged, and shown, while the run undoes its other moves.
            this.storage.transactionSync(() => {
              this.setEntry(entry, 'held', held);
              this.update(batch, { conflicts: batch.conflicts + 1 });
            });
            throw new Changed('entry_changed');
          }
        }
        const revision = trashed.revision;
        this.storage.transactionSync(() => {
          this.setEntry(entry, 'trashed', revision);
          this.update(batch, { moved: batch.moved + 1, cursor: entry.position + 1 });
        });
        // A write between the check and the move sent other bytes into the trash: recorded as trashed, the undo moves
        // them back to their key.
        if (!this.sameContent(entry, trashed)) throw new Changed('entry_changed');
      } else this.update(batch, { cursor: entry.position + 1 });
    }
    if (batch.cursor < batch.entry_count) {
      this.update(batch, { errors: 0, next_at: now + STEP_MS });
      return;
    }
    log({ trashed: batch.moved, bytes: batch.total_bytes });
    this.update(batch, {
      phase: 'trashed',
      trashed_at: now,
      purge_after: now + GRACE_MS,
      errors: 0,
      next_at: now + GRACE_MS,
    });
  }

  /** The entry the failed run was moving, when that move happened and only its answer was lost: recorded as trashed, the
   * undo moves it back too. */
  private async settle(batch: BatchRow, dropbox: Dropbox): Promise<void> {
    const entry = this.window(batch, 1)[0];
    if (entry?.state !== 'listed') return;
    const trashed = await this.current(dropbox, batch.namespace, trashKey(batch.manifest_id, entry.key));
    this.storage.transactionSync(() => {
      if (trashed !== null) this.setEntry(entry, 'trashed', trashed.revision);
      this.update(batch, { moved: batch.moved + (trashed === null ? 0 : 1), cursor: batch.entry_count });
    });
  }

  /** Whether an entry is back at its key with nothing left of it in the trash: its move back answered before, unheard. */
  private async back(batch: BatchRow, dropbox: Dropbox, entry: EntryRow): Promise<boolean> {
    const current = await this.current(dropbox, batch.namespace, entry.key);
    if (current === null || !this.sameContent(entry, current)) return false;
    return (await this.current(dropbox, batch.namespace, trashKey(batch.manifest_id, entry.key))) === null;
  }

  /** Moves trashed entries back to their keys: an undo after a failed move, or the owner's restore_trash. */
  private async restore(batch: BatchRow, dropbox: Dropbox, now: number): Promise<void> {
    if (batch.phase === 'undoing') await this.settle(batch, dropbox);
    const entries = this.storage.sql
      .exec<EntryRow>(
        "SELECT * FROM cleanup_entries WHERE namespace = ? AND manifest_id = ? AND state = 'trashed' ORDER BY position LIMIT ?",
        batch.namespace,
        batch.manifest_id,
        RESTORES_PER_STEP,
      )
      .toArray();
    for (const entry of entries) {
      let state: EntryRow['state'] = 'restored';
      try {
        await dropbox.json('files/move_v2', {
          from_path: providerPath(batch.namespace, trashKey(batch.manifest_id, entry.key)),
          to_path: providerPath(batch.namespace, entry.key),
          allow_shared_folder: false,
          autorename: false,
          allow_ownership_transfer: false,
        });
      } catch (error) {
        // An object back at its key, or none left in the trash: held, never purged, reported.
        if (!(error instanceof RpcError) || (error.reason !== 'REVISION_CONFLICT' && error.reason !== 'NOT_FOUND'))
          throw error;
        if (!(await this.back(batch, dropbox, entry))) state = 'held';
      }
      this.storage.transactionSync(() => {
        this.setEntry(entry, state);
        this.update(
          batch,
          state === 'restored' ? { restored: batch.restored + 1 } : { conflicts: batch.conflicts + 1 },
        );
      });
    }
    if (entries.length === RESTORES_PER_STEP) {
      this.update(batch, { errors: 0, next_at: now + STEP_MS });
      return;
    }
    const held = batch.conflicts > 0;
    if (batch.phase === 'undoing') this.update(batch, { phase: held ? 'held' : 'failed', finished_at: now, errors: 0 });
    else
      this.update(
        batch,
        held
          ? { phase: 'held', restore_code: 'restore_conflict', finished_at: now, errors: 0 }
          : { phase: 'restored', finished_at: now, errors: 0 },
      );
    log({ restored: batch.restored, held: batch.conflicts });
  }

  /** Deletes trashed entries at exactly their trashed revision; their bytes leave the namespace's total. */
  private async purge(batch: BatchRow, dropbox: Dropbox, quota: Pick<Quota, 'add'>, now: number): Promise<void> {
    const entries = this.storage.sql
      .exec<EntryRow>(
        "SELECT * FROM cleanup_entries WHERE namespace = ? AND manifest_id = ? AND state = 'trashed' ORDER BY position LIMIT ?",
        batch.namespace,
        batch.manifest_id,
        PURGES_PER_STEP,
      )
      .toArray();
    for (const entry of entries) {
      try {
        await dropbox.json('files/delete_v2', {
          path: providerPath(batch.namespace, trashKey(batch.manifest_id, entry.key)),
          parent_rev: entry.trash_revision,
        });
      } catch (error) {
        if (!(error instanceof RpcError) || error.reason !== 'NOT_FOUND') throw error;
      }
      this.storage.transactionSync(() => {
        this.setEntry(entry, 'purged');
        this.update(batch, { purged: batch.purged + 1 });
        quota.add(batch.namespace, -entry.size_bytes);
      });
    }
    if (entries.length === PURGES_PER_STEP) {
      this.update(batch, { errors: 0, next_at: now + STEP_MS });
      return;
    }
    log({ purged: batch.purged });
    this.update(batch, { phase: 'purged', finished_at: now, errors: 0 });
  }
}

/** Where a restore_trash run is: running while its batch restores, then succeeded or failed with its code. */
export function trashRestoreProgress(batch: BatchRow | null, runId: string): Progress {
  if (batch?.restore_run !== runId) return { state: 'failed', code: 'run_lost' };
  const counters = { restored: batch.restored, held: batch.conflicts };
  if (batch.phase === 'restoring') return { state: 'running' };
  if (batch.phase === 'restored') return { state: 'succeeded', counters };
  return { state: 'failed', code: batch.restore_code || 'run_lost', counters };
}

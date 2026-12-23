import type { Env } from './types.ts';
import { canonicalJSON, verifyBackupReceipt, type BackupReceipt } from './backup.ts';
import { sha256 } from './security.ts';
import type { NativeBackupMarker, NativeBackupObject } from './native-backup-format.ts';
import { startAt } from './r2.ts';

type Executor = 'native' | 'external';
/** A JSON request body as its sender wrote it: each field is checked where it is used. */
type Body = Partial<Record<string, unknown>>;
/** A Durable Object SQLite row exported as it is stored. */
type SqlRow = Record<string, SqlStorageValue>;
/** A stored block's metadata (its name, hash and size, and for a table page its position). */
type Block = Partial<Record<string, unknown>>;
/** An object of a snapshot's inventory: its key, size, etag and metadata as listed at the cut. */
type SnapshotObject = {
  key: string;
  size: number;
  etag: string;
  uploaded: string;
  customMetadata: Record<string, string>;
  httpMetadata: R2HTTPMetadata;
};
/** A snapshot's manifest: its blocks' and objects' metadata, never an application key. */
type Manifest = {
  version: 1;
  backup_id: string;
  created_at: string;
  cut_at: string | null;
  cut_seq: number | null;
  blocks: unknown[];
  objects: unknown[];
  credential_key_included: false;
};
/** The intake policy a snapshot freezes at its cut (readIntakePolicy): what new mail records while writes are held. */
export type IntakePolicy = {
  mode: 'forward' | 'archive';
  revision: string;
  policy_error: string;
  lifecycle_policy_version: number | null;
  raw_retention_days: number | null;
  content_retention_days: number | null;
  ledger_retention_days: number | null;
};
interface Lease {
  id: string;
  state: 'draining' | 'settling' | 'ready' | 'expired' | 'cancelled' | 'remote_verified';
  created_at: string;
  expires_at: number;
  cut_seq: number | null;
  cut_at: string | null;
  policy: IntakePolicy | null;
  objects_done: boolean;
  object_cursor: string | null;
  control_sha256?: string;
  schema_sha256?: string;
  tables?: string[];
  manifest_sha256?: string;
  remote_locator?: string;
  verified_at?: string;
  receipt_sync_pending?: boolean;
  executor?: 'native' | 'external';
  verification?: 'native_readback_verified';
  source_manifest_sha256?: string;
  native_marker_pending?: boolean;
}
/** No API write runs this long: a write lease this old was left by a request that ended before it could release it (the
 * browser went away, or the object restarted). */
const STALE_WRITER_MS = 15 * 60_000;
const activeStates = new Set(['draining', 'settling', 'ready']);
const TABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const PAGE_SIZE = 100;
const ROWID = '__mailhero_rowid';
const EXPORT_MAX_ROWS = 50_000;
const EXPORT_MAX_BYTES = 16 * 1024 * 1024;
const responseError = (status: number, code: string) => Response.json({ error: { code } }, { status });
/** The key a stored job names (a parse job's raw object), if it names one. */
function jobKey(payload: string): string | undefined {
  const job = JSON.parse(payload) as Partial<Record<string, unknown>>;
  return typeof job.key === 'string' ? job.key : undefined;
}
/** A remote verifier's receipt, if the body holds one with every field a string. */
function receiptOf(value: unknown): BackupReceipt | null {
  if (typeof value !== 'object' || value === null) return null;
  const { backup_id, manifest_sha256, remote_locator, verified_at } = value as Partial<Record<string, unknown>>;
  return typeof backup_id === 'string' &&
    typeof manifest_sha256 === 'string' &&
    typeof remote_locator === 'string' &&
    typeof verified_at === 'string'
    ? { ...(value as BackupReceipt), backup_id, manifest_sha256, remote_locator, verified_at }
    : null;
}

export async function readIntakePolicy(env: Env): Promise<IntakePolicy> {
  // The retention columns came with a later migration: a database without them reads them as null.
  const value = await env.DB.prepare(
    `SELECT s.*,r.id AS revision_id FROM app_settings s
    LEFT JOIN webhook_endpoints e ON e.id=s.current_endpoint_id
    LEFT JOIN endpoint_revisions r ON r.id=e.current_revision_id WHERE s.id=1`,
  ).first<{
    mode: string;
    revision_id: string | null;
    lifecycle_policy_version?: number | null;
    raw_retention_days?: number | null;
    content_retention_days?: number | null;
    ledger_retention_days?: number | null;
  }>();
  if (!value) throw new Error('policy_unavailable');
  return {
    mode: value.mode === 'forward' && value.revision_id ? 'forward' : 'archive',
    revision: value.mode === 'forward' ? (value.revision_id ?? '') : '',
    policy_error: '',
    lifecycle_policy_version: value.lifecycle_policy_version ?? null,
    raw_retention_days: value.raw_retention_days ?? null,
    content_retention_days: value.content_retention_days ?? null,
    ledger_retention_days: value.ledger_retention_days ?? null,
  };
}

/** Snapshot coordinator. This object never exports application encryption keys.
 * A backup freezes normal writes but raw intake remains durably sequenced. */
export class BackupState {
  private readonly storage: DurableObjectStorage;
  private readonly env: Env;
  private readonly pipelineRunning: () => boolean;
  constructor(storage: DurableObjectStorage, env: Env, pipelineRunning: () => boolean) {
    this.storage = storage;
    this.env = env;
    this.pipelineRunning = pipelineRunning;
    storage.sql.exec('CREATE TABLE IF NOT EXISTS backup_control(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS mutation_leases(id TEXT PRIMARY KEY,created INTEGER NOT NULL)');
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS backup_objects
      (backup_id TEXT NOT NULL,key TEXT NOT NULL,metadata TEXT NOT NULL,PRIMARY KEY(backup_id,key))`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS backup_object_pages
      (backup_id TEXT NOT NULL,cursor TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(backup_id,cursor))`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS backup_blocks
      (backup_id TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(backup_id,name))`);
    // Keyset position after each full database page, keyed by its block name.
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS backup_table_cursors
      (backup_id TEXT NOT NULL,name TEXT NOT NULL,last_rowid INTEGER NOT NULL,PRIMARY KEY(backup_id,name))`);
  }
  private read(): Lease | null {
    const value = this.storage.sql
      .exec<{ value: string }>('SELECT value FROM backup_control WHERE id=1')
      .toArray()[0]?.value;
    return value ? (JSON.parse(value) as Lease) : null;
  }
  private save(lease: Lease): void {
    this.storage.sql.exec(
      'INSERT INTO backup_control VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      JSON.stringify(lease),
    );
  }
  current(): Lease | null {
    const lease = this.read();
    if (lease && activeStates.has(lease.state) && lease.expires_at <= Date.now()) {
      lease.state = 'expired';
      this.save(lease);
    }
    return lease;
  }
  paused(): boolean {
    const lease = this.current();
    return !!lease && activeStates.has(lease.state);
  }
  nextExpiry(): number | null {
    const lease = this.current();
    return lease && activeStates.has(lease.state) ? lease.expires_at : null;
  }
  frozenPolicy(): IntakePolicy | null {
    const lease = this.current();
    return lease && activeStates.has(lease.state) ? lease.policy : null;
  }
  /** Internal entry point, never selected by an HTTP request body. */
  async beginNative(): Promise<string> {
    const response = await this.fetch(
      new Request('https://coordinator/backup/begin', {
        method: 'POST',
        body: JSON.stringify({ lease_seconds: 1800 }),
      }),
      'native',
    );
    if (!response?.ok) throw new Error('native_backup_begin_unavailable');
    const value = await response.json<{ backup_id: string }>();
    const lease = this.current();
    if (!lease || lease.id !== value.backup_id || !activeStates.has(lease.state))
      throw new Error('native_backup_begin_unavailable');
    lease.executor = 'native';
    this.save(lease);
    return lease.id;
  }
  nativeReady(id: string): boolean {
    return this.requireReady(id)?.executor === 'native';
  }
  private nativeExpired(lease: Lease | null, id?: string): boolean {
    return lease?.executor === 'native' && lease.state === 'expired' && (id === undefined || lease.id === id);
  }
  cancelNative(id: string): Promise<void> {
    try {
      const lease = this.current();
      if (lease?.id === id && lease.executor === 'native' && activeStates.has(lease.state)) {
        lease.state = 'cancelled';
        this.save(lease);
      }
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
  /** The native runner has copied and read-back verified every snapshot file.
   * This is intentionally not exposed by fetch(): the external HMAC contract
   * cannot be bypassed by setting a request's proof/type field. */
  async commitNativeVerified(marker: NativeBackupMarker, sourceManifestHash: string): Promise<void> {
    const completed = this.current();
    if (
      completed?.id === marker.backup_id &&
      completed.state === 'remote_verified' &&
      completed.verification === 'native_readback_verified' &&
      completed.manifest_sha256 === marker.manifest_sha256 &&
      completed.source_manifest_sha256 === sourceManifestHash &&
      completed.remote_locator === marker.key
    )
      return;
    if (this.nativeExpired(completed, marker.backup_id)) throw new Error('native_backup_lease_expired');
    const lease = this.requireReady(marker.backup_id);
    // The marker comes back from the runner's stored state: its proof is checked, not trusted.
    const proof: string = marker.proof;
    if (
      !lease ||
      lease.executor !== 'native' ||
      proof !== 'native_readback_verified' ||
      !/^[0-9a-f]{64}$/.test(marker.manifest_sha256) ||
      !/^[0-9a-f]{64}$/.test(marker.sha256)
    )
      throw new Error('native_backup_not_ready');
    let preparedHash = lease.source_manifest_sha256;
    if (!preparedHash) {
      // Finish a snapshot prepared before inventories moved from SQLite to R2.
      const exported = await this.fetch(new Request(`https://coordinator/backup/manifest?backup_id=${lease.id}`));
      if (!exported?.ok) throw new Error('native_backup_incomplete');
      preparedHash = (await exported.json<{ manifest_sha256: string }>()).manifest_sha256;
    }
    if (preparedHash !== sourceManifestHash || !this.nativeReady(lease.id))
      throw new Error('native_backup_manifest_changed');
    lease.state = 'remote_verified';
    lease.manifest_sha256 = marker.manifest_sha256;
    lease.source_manifest_sha256 = sourceManifestHash;
    lease.remote_locator = marker.key;
    lease.verified_at = marker.verified_at;
    lease.verification = marker.proof;
    lease.receipt_sync_pending = true;
    lease.native_marker_pending = true;
    this.save(lease);
  }
  async finalizeNativeMarker(id: string): Promise<void> {
    const lease = this.current();
    if (lease?.id !== id || lease.state !== 'remote_verified' || lease.verification !== 'native_readback_verified')
      throw new Error('native_backup_not_committed');
    lease.native_marker_pending = false;
    this.save(lease);
    await this.syncReceipt();
  }
  status() {
    const lease = this.current(),
      idle: { state: 'idle'; policy?: IntakePolicy | null } = { state: 'idle' };
    const writers = this.storage.sql
      .exec<{ count: number; oldest: number | null }>('SELECT count(*) count,min(created) oldest FROM mutation_leases')
      .one();
    return {
      ...(lease ?? idle),
      executor: lease?.executor ?? 'external',
      backup_id: lease?.id ?? null,
      paused: this.paused(),
      active_writers: writers.count,
      oldest_writer_at: writers.oldest,
      pending_uploads:
        lease?.cut_seq === null || !lease
          ? null
          : this.storage.sql
              .exec<{ count: number }>(
                "SELECT count(*) count FROM ingest_uploads WHERE seq<=? AND status='uploading'",
                lease.cut_seq,
              )
              .one().count,
    };
  }
  async progress(): Promise<void> {
    let lease = this.current();
    if (!lease || !activeStates.has(lease.state)) return;
    const progressingID = lease.id;
    if (lease.state === 'draining') {
      // A stale write lease must not hold this snapshot, and the ones after it, until they expire.
      this.storage.sql.exec('DELETE FROM mutation_leases WHERE created<=?', Date.now() - STALE_WRITER_MS);
      if (
        this.pipelineRunning() ||
        this.storage.sql.exec<{ n: number }>('SELECT count(*) n FROM mutation_leases').one().n
      )
        return;
      const policy = await readIntakePolicy(this.env);
      lease = this.current();
      if (!lease || lease.id !== progressingID || lease.state !== 'draining') return;
      lease.policy = policy;
      lease.cut_seq = this.storage.sql
        .exec<{ seq: number }>('SELECT value seq FROM intake_control WHERE id=1')
        .one().seq;
      lease.cut_at = new Date().toISOString();
      lease.state = 'settling';
      this.save(lease);
    }
    if (lease.state === 'settling') {
      const waiting = this.storage.sql
        .exec<{ key: string; seq: number }>(
          "SELECT key,seq FROM ingest_uploads WHERE seq<=? AND status='uploading' ORDER BY seq LIMIT 20",
          lease.cut_seq,
        )
        .toArray();
      for (const item of waiting) {
        const object = await this.env.MAIL_STORE.head(item.key);
        if (object && object.customMetadata?.ingest_seq === String(item.seq))
          this.storage.sql.exec(
            "UPDATE ingest_uploads SET status='saved',settled=? WHERE key=? AND status='uploading'",
            Date.now(),
            item.key,
          );
      }
      lease = this.current();
      if (!lease || lease.id !== progressingID || lease.state !== 'settling') return;
      const pending = this.storage.sql
        .exec<{ n: number }>("SELECT count(*) n FROM ingest_uploads WHERE seq<=? AND status='uploading'", lease.cut_seq)
        .one().n;
      if (!pending) {
        lease.state = 'ready';
        this.save(lease);
      }
    }
  }
  async syncReceipt(): Promise<void> {
    const lease = this.current();
    if (
      lease?.state !== 'remote_verified' ||
      !lease.receipt_sync_pending ||
      !lease.verified_at ||
      lease.native_marker_pending
    )
      return;
    try {
      await this.env.DB.prepare(
        'UPDATE app_settings SET last_backup_at=? WHERE id=1 AND (last_backup_at IS NULL OR last_backup_at<?)',
      )
        .bind(lease.verified_at, lease.verified_at)
        .run();
      const current = this.current();
      if (current?.id === lease.id && current.state === 'remote_verified') {
        current.receipt_sync_pending = false;
        this.save(current);
      }
    } catch {
      /* Receipt is durable in DO; Alarm retries the metadata index. */
    }
  }
  private requireReady(id: unknown): Lease | null {
    const lease = this.current();
    return lease !== null && lease.id === id && lease.state === 'ready' ? lease : null;
  }
  private nativeRunActive(): boolean {
    // The native runner must durably finish its marker/index/rotation before an
    // external begin may replace backup_control. Its progress is written before
    // releasing this guard, so a crash cannot strand an old completion behind a
    // new lease. Older objects/tests may not have initialized the runner yet.
    if (
      !this.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='native_backup_control'")
        .toArray().length
    )
      return false;
    const row = this.storage.sql
      .exec<{ value: string }>('SELECT value FROM native_backup_control WHERE id=1')
      .toArray()[0];
    if (!row) return false;
    const value = JSON.parse(row.value) as { phase?: string };
    return !!value.phase && !['idle', 'complete', 'failed'].includes(value.phase);
  }
  private block(lease: Lease, name: string, value: Block): void {
    this.storage.sql.exec(
      'INSERT INTO backup_blocks VALUES(?,?,?) ON CONFLICT(backup_id,name) DO UPDATE SET value=excluded.value',
      lease.id,
      name,
      canonicalJSON(value),
    );
  }
  private blockValue(lease: Lease, name: string): Block | null {
    const row = this.storage.sql
      .exec<{ value: string }>('SELECT value FROM backup_blocks WHERE backup_id=? AND name=?', lease.id, name)
      .toArray()[0];
    return row ? (JSON.parse(row.value) as Block) : null;
  }
  private async exportBlock(lease: Lease, name: string, data: unknown, extra: Block = {}): Promise<Response> {
    const serialized = canonicalJSON(data),
      hash = await sha256(serialized);
    if (!this.requireReady(lease.id)) return responseError(409, 'backup_lease_expired');
    this.block(lease, name, { name, sha256: hash, bytes: new TextEncoder().encode(serialized).length, ...extra });
    return new Response(serialized, { headers: { 'Content-Type': 'application/json', 'X-Content-SHA256': hash } });
  }
  private manifestFits(lease: Lease): boolean {
    const objects = this.storage.sql
      .exec<{ n: number; bytes: number }>(
        'SELECT count(*) n,COALESCE(sum(length(CAST(metadata AS BLOB))),0) bytes FROM backup_objects WHERE backup_id=?',
        lease.id,
      )
      .one();
    const blocks = this.storage.sql
      .exec<{ n: number; bytes: number }>(
        'SELECT count(*) n,COALESCE(sum(length(CAST(value AS BLOB))),0) bytes FROM backup_blocks WHERE backup_id=?',
        lease.id,
      )
      .one();
    return objects.n + blocks.n <= EXPORT_MAX_ROWS && objects.bytes + blocks.bytes + 1024 <= EXPORT_MAX_BYTES;
  }
  private async manifest(
    lease: Lease,
    sourceObjects?: NativeBackupObject[],
  ): Promise<{ value: Manifest; hash: string }> {
    const blocks = this.storage.sql
      .exec<{ value: string }>('SELECT value FROM backup_blocks WHERE backup_id=? ORDER BY name', lease.id)
      .toArray()
      .map((row): unknown => JSON.parse(row.value));
    const objects =
      sourceObjects ??
      this.storage.sql
        .exec<{ metadata: string }>('SELECT metadata FROM backup_objects WHERE backup_id=? ORDER BY key', lease.id)
        .toArray()
        .map((row): unknown => JSON.parse(row.metadata));
    const value: Manifest = {
      version: 1,
      backup_id: lease.id,
      created_at: lease.created_at,
      cut_at: lease.cut_at,
      cut_seq: lease.cut_seq,
      blocks,
      objects,
      credential_key_included: false,
    };
    return { value, hash: await sha256(canonicalJSON(value)) };
  }
  private objectPage(
    lease: Lease,
    page: R2Objects,
  ): { objects: SnapshotObject[]; next_cursor: string | null; complete: boolean } {
    // A ready lease has its cut; a missing one compares as 0, as a null did.
    const cut = lease.cut_seq ?? 0;
    const objects = page.objects
      .filter(
        (object) =>
          !object.key.startsWith('raw/') ||
          !object.customMetadata?.ingest_seq ||
          Number(object.customMetadata.ingest_seq) <= cut,
      )
      .map((object) => ({
        key: object.key,
        size: object.size,
        etag: object.etag,
        uploaded: object.uploaded.toISOString(),
        customMetadata: object.customMetadata ?? {},
        httpMetadata: object.httpMetadata ?? {},
      }));
    return { objects, next_cursor: page.truncated ? page.cursor : null, complete: !page.truncated };
  }
  /** Native-only: inventory bytes live in the runner's R2 checkpoint, never per-object SQL rows. */
  async prepareNativeManifest(objects: NativeBackupObject[]): Promise<{ manifest: Manifest; manifest_sha256: string }> {
    const lease = this.current();
    if (this.nativeExpired(lease)) throw new Error('native_backup_lease_expired');
    if (!lease || !this.nativeReady(lease.id)) throw new Error('native_backup_not_ready');
    if (!this.exportsComplete(lease)) throw new Error('native_backup_incomplete');
    const manifest = await this.manifest(lease, objects);
    if (
      objects.length > EXPORT_MAX_ROWS ||
      new TextEncoder().encode(canonicalJSON(manifest.value)).byteLength > EXPORT_MAX_BYTES
    ) {
      throw new Error('native_backup_manifest_limit');
    }
    if (!this.nativeReady(lease.id)) throw new Error('native_backup_lease_expired');
    lease.source_manifest_sha256 = manifest.hash;
    this.save(lease);
    return { manifest: manifest.value, manifest_sha256: manifest.hash };
  }
  private exportsComplete(lease: Lease): boolean {
    if (!lease.tables || !this.blockValue(lease, 'control.json') || !this.blockValue(lease, 'database-schema.json'))
      return false;
    for (const table of lease.tables) {
      const blocks = this.storage.sql
        .exec<{ value: string }>(
          'SELECT value FROM backup_blocks WHERE backup_id=? AND name LIKE ?',
          lease.id,
          `database/${table}/%`,
        )
        .toArray();
      if (!blocks.some((block) => (JSON.parse(block.value) as Block).complete)) return false;
    }
    return true;
  }
  async fetch(request: Request, executor: Executor = 'external'): Promise<Response | null> {
    const url = new URL(request.url),
      path = url.pathname;
    const route = `${request.method} ${path}`;
    if (route === 'POST /mutation/begin') return this.beginMutation();
    if (route === 'POST /mutation/end') return this.endMutation(request);
    if (!path.startsWith('/backup/')) return null;
    switch (route) {
      case 'GET /backup/writers':
        return this.writers();
      case 'POST /backup/reconcile-writer':
        return this.reconcileWriter(request);
      case 'GET /backup/status':
        await this.progress();
        await this.syncReceipt();
        return this.publicStatus();
      case 'POST /backup/begin':
        return this.begin(request, executor);
      case 'POST /backup/cancel':
        return this.cancel(request, executor);
      default:
        return this.leaseRoute(request, url, executor);
    }
  }
  private beginMutation(): Response {
    if (this.paused()) return responseError(503, 'backup_in_progress');
    const id = crypto.randomUUID();
    this.storage.sql.exec('INSERT INTO mutation_leases VALUES(?,?)', id, Date.now());
    return Response.json({ id });
  }
  private async endMutation(request: Request): Promise<Response> {
    const input = await request.json<Body>();
    if (typeof input.id !== 'string') return responseError(400, 'invalid_lease');
    this.storage.sql.exec('DELETE FROM mutation_leases WHERE id=?', input.id);
    return new Response(null, { status: 204 });
  }
  private writers(): Response {
    const rows = this.storage.sql
      .exec<{ id: string; created: number }>('SELECT id,created FROM mutation_leases ORDER BY created LIMIT 100')
      .toArray();
    return Response.json({
      writers: rows.map((row) => ({
        id: row.id,
        created_at: new Date(row.created).toISOString(),
        age_ms: Math.max(0, Date.now() - row.created),
      })),
    });
  }
  private async reconcileWriter(request: Request): Promise<Response> {
    const input = await request.json<Body>();
    if (
      this.env.MAINTENANCE_MODE !== 'true' ||
      input.confirmed_quiescent !== true ||
      typeof input.writer_id !== 'string'
    )
      return responseError(409, 'maintenance_and_quiescence_confirmation_required');
    if (this.paused()) return responseError(409, 'cancel_backup_before_writer_reconciliation');
    const writer = this.storage.sql
      .exec<{ created: number }>('SELECT created FROM mutation_leases WHERE id=?', input.writer_id)
      .toArray()[0];
    if (!writer) return responseError(404, 'writer_not_found');
    if (Date.now() - writer.created < STALE_WRITER_MS) return responseError(409, 'writer_not_old_enough');
    this.storage.sql.exec('DELETE FROM mutation_leases WHERE id=?', input.writer_id);
    return Response.json({ reconciled: true, writer_id: input.writer_id });
  }
  /** The status without the frozen intake policy. */
  private publicStatus(): Response {
    const { policy: _policy, ...publicStatus } = this.status();
    return Response.json(publicStatus);
  }
  private async begin(request: Request, executor: Executor): Promise<Response> {
    if (executor === 'external' && this.env.NATIVE_BACKUP_ENABLED === 'true')
      return responseError(410, 'native_backup_runner_required');
    if (this.paused()) return responseError(409, 'backup_already_active');
    if (executor === 'external' && this.nativeRunActive())
      return responseError(409, 'native_backup_completion_pending');
    await this.syncReceipt();
    if (this.current()?.receipt_sync_pending) return responseError(503, 'backup_receipt_index_pending');
    const input = await request.json<Body>();
    const seconds = input.lease_seconds ?? 900;
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 30 || seconds > 1800)
      return responseError(400, 'invalid_lease_duration');
    if (this.paused()) return responseError(409, 'backup_already_active');
    const lease: Lease = {
      id: crypto.randomUUID(),
      state: 'draining',
      created_at: new Date().toISOString(),
      expires_at: Date.now() + seconds * 1000,
      cut_seq: null,
      cut_at: null,
      policy: null,
      objects_done: false,
      object_cursor: null,
      executor,
    };
    this.save(lease);
    // Previous inventories are backup-only metadata. Keep the last receipt in
    // the external verified backup instead of growing the live DO forever.
    this.storage.sql.exec('DELETE FROM backup_objects');
    this.storage.sql.exec('DELETE FROM backup_blocks');
    this.storage.sql.exec('DELETE FROM backup_object_pages');
    this.storage.sql.exec('DELETE FROM backup_table_cursors');
    await this.progress();
    return this.publicStatus();
  }
  private async cancel(request: Request, executor: Executor): Promise<Response> {
    const input = await request.json<Body>(),
      lease = this.current();
    if (lease?.executor === 'native' && executor === 'external') return responseError(409, 'native_backup_owned');
    if (!lease || lease.id !== input.backup_id || !activeStates.has(lease.state))
      return responseError(409, 'backup_not_active');
    lease.state = 'cancelled';
    this.save(lease);
    return Response.json({ backup_id: lease.id, state: lease.state });
  }
  /** The routes of one snapshot: a finished snapshot's finish again, else a ready lease's exports and finish. */
  private async leaseRoute(request: Request, url: URL, executor: Executor): Promise<Response> {
    const path = url.pathname;
    const input = request.method === 'POST' ? await request.json<Body>() : null;
    const completed = this.current();
    if (path === '/backup/finish' && completed?.executor === 'native' && executor === 'external')
      return responseError(409, 'native_backup_owned');
    if (
      path === '/backup/finish' &&
      completed &&
      completed.id === input?.backup_id &&
      completed.state === 'remote_verified' &&
      input.manifest_sha256 === completed.manifest_sha256
    ) {
      await this.syncReceipt();
      return Response.json({
        backup_id: completed.id,
        state: completed.state,
        manifest_sha256: completed.manifest_sha256,
        receipt_sync_pending: this.current()?.receipt_sync_pending ?? false,
      });
    }
    const lease = this.requireReady(input?.backup_id ?? url.searchParams.get('backup_id'));
    if (!lease) return responseError(409, 'backup_not_ready_or_expired');
    return this.readyRoute(request.method, url, { lease, input, executor });
  }
  private async readyRoute(
    method: string,
    url: URL,
    call: { lease: Lease; input: Body | null; executor: Executor },
  ): Promise<Response> {
    const { lease, input, executor } = call;
    const path = url.pathname;
    if (method === 'GET') {
      switch (path) {
        case '/backup/control':
          return this.exportControl(lease);
        case '/backup/database-schema':
          return this.exportSchema(lease);
        case '/backup/database':
          return this.exportTable(lease, url);
        case '/backup/objects':
          return this.objects(lease, url.searchParams.get('cursor') || null, executor);
        case '/backup/object':
          return this.object(lease, url.searchParams.get('key') ?? '');
      }
    }
    if ((path === '/backup/manifest' || path === '/backup/finish') && !this.manifestFits(lease))
      return responseError(413, 'backup_manifest_export_limit');
    if (method === 'GET' && path === '/backup/manifest') {
      if (!lease.objects_done || !this.exportsComplete(lease)) return responseError(409, 'snapshot_export_incomplete');
      const manifest = await this.manifest(lease);
      return Response.json({ manifest: manifest.value, manifest_sha256: manifest.hash });
    }
    if (method === 'POST' && path === '/backup/finish') return this.finish(lease, input ?? {});
    return responseError(404, 'not_found');
  }
  private exportControl(lease: Lease): Promise<Response> {
    // Completed ingestion history is already represented in D1 and immutable
    // R2 metadata. Keep only the upload state still needed by scheduler jobs.
    // Keys come from the unsettled-status index and the job list, never from
    // a walk over all intake history.
    const uploadPredicate = `u.key IN(SELECT key FROM ingest_uploads INDEXED BY ingest_uploads_status WHERE status='uploading' AND seq<=?
        UNION SELECT substr(id,7) FROM jobs WHERE substr(id,1,6)='parse:') AND u.seq<=?`;
    const totals = this.storage.sql
      .exec<{ n: number; bytes: number }>(
        `SELECT sum(n) n,sum(bytes) bytes FROM (
        SELECT count(*) n,COALESCE(sum(1024+6*length(CAST(policy AS BLOB))),0) bytes FROM ingest_uploads u WHERE ${uploadPredicate}
        UNION ALL SELECT count(*),COALESCE(sum(1024+6*length(CAST(payload AS BLOB))),0) FROM jobs
        UNION ALL SELECT count(*),count(*)*1024 FROM capacity_allocations WHERE released=0
        UNION ALL SELECT count(*),count(*)*512 FROM ingress_reservations
        UNION ALL SELECT count(*),count(*)*128 FROM control)`,
        lease.cut_seq,
        lease.cut_seq,
      )
      .one();
    if (totals.n > EXPORT_MAX_ROWS || totals.bytes > EXPORT_MAX_BYTES)
      return Promise.resolve(responseError(413, 'backup_control_export_limit'));
    const uploads = this.storage.sql
      .exec<SqlRow>(
        `SELECT * FROM ingest_uploads u WHERE ${uploadPredicate} ORDER BY seq`,
        lease.cut_seq,
        lease.cut_seq,
      )
      .toArray();
    const postCut = new Set(
      this.storage.sql
        .exec<{ key: string }>('SELECT key FROM ingest_uploads WHERE seq>?', lease.cut_seq)
        .toArray()
        .map((row) => row.key),
    );
    const jobs = this.storage.sql
      .exec<SqlRow & { payload: string }>('SELECT * FROM jobs ORDER BY id')
      .toArray()
      .filter((row) => {
        const key = jobKey(row.payload);
        return key === undefined || !postCut.has(key);
      });
    const allocations = this.storage.sql
      .exec<SqlRow & { key: string }>('SELECT * FROM capacity_allocations WHERE released=0 ORDER BY key')
      .toArray()
      .filter((row) => !postCut.has(row.key));
    return this.exportBlock(lease, 'control.json', {
      version: 1,
      cut_seq: lease.cut_seq,
      policy: lease.policy,
      jobs,
      ingress_reservations: this.storage.sql
        .exec<SqlRow & { id: string }>('SELECT * FROM ingress_reservations ORDER BY id')
        .toArray()
        .filter((row) => !postCut.has(row.id)),
      uploads,
      capacity: this.storage.sql.exec<SqlRow>('SELECT * FROM capacity_control').toArray(),
      allocations,
      control: this.storage.sql.exec<SqlRow>('SELECT * FROM control ORDER BY id').toArray(),
      alarm_restore: 'rebuild_and_force_pause',
    });
  }
  private async exportSchema(lease: Lease): Promise<Response> {
    const rows = (
      await this.env.DB.prepare(
        `SELECT type,name,tbl_name,sql FROM sqlite_schema
        WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND sql IS NOT NULL ORDER BY type,name`,
      ).all<{ type: string; name: string; tbl_name: string; sql: string }>()
    ).results;
    const tables = rows.filter((row) => row.type === 'table' && TABLE_NAME.test(row.name)).map((row) => row.name);
    if (!tables.includes('app_settings') || !tables.includes('messages'))
      return responseError(503, 'backup_schema_invalid');
    if (!this.requireReady(lease.id)) return responseError(409, 'backup_lease_expired');
    lease.tables = tables;
    this.save(lease);
    return this.exportBlock(lease, 'database-schema.json', { schema: rows, tables });
  }
  /** The keyset cursor after the page before `offset`, or null on the first page or for a page an older Worker
   * exported without one. */
  private tableCursor(lease: Lease, previous: string, offset: number): { last_rowid: number } | null {
    return offset
      ? (this.storage.sql
          .exec<{
            last_rowid: number;
          }>('SELECT last_rowid FROM backup_table_cursors WHERE backup_id=? AND name=?', lease.id, previous)
          .toArray()[0] ?? null)
      : null;
  }
  private async exportTable(lease: Lease, url: URL): Promise<Response> {
    const table = url.searchParams.get('table') ?? '',
      offset = Number(url.searchParams.get('offset') ?? 0);
    if (
      !lease.tables?.includes(table) ||
      !TABLE_NAME.test(table) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % PAGE_SIZE
    )
      return responseError(400, 'invalid_export_page');
    const name = `database/${table}/${offset}.json`,
      previous = `database/${table}/${offset - PAGE_SIZE}.json`;
    if (offset && !this.blockValue(lease, previous)) return responseError(409, 'export_pages_out_of_order');
    // Keyset pages read ~100 rows each. A page exported by an older Worker in
    // this lease has no cursor, so continue it with the equivalent OFFSET.
    const cursor = this.tableCursor(lease, previous, offset);
    const select = `SELECT rowid AS "${ROWID}",* FROM "${table}"`;
    const read = (
      await (
        !offset
          ? this.env.DB.prepare(`${select} ORDER BY rowid LIMIT ?`).bind(PAGE_SIZE)
          : cursor
            ? this.env.DB.prepare(`${select} WHERE rowid>? ORDER BY rowid LIMIT ?`).bind(cursor.last_rowid, PAGE_SIZE)
            : this.env.DB.prepare(`${select} ORDER BY rowid LIMIT ? OFFSET ?`).bind(PAGE_SIZE, offset)
      ).all()
    ).results;
    const last = read.at(-1)?.[ROWID];
    const rows = read.map(({ [ROWID]: _rowid, ...row }) => row);
    if (rows.length === PAGE_SIZE)
      this.storage.sql.exec(
        `INSERT INTO backup_table_cursors VALUES(?,?,?)
        ON CONFLICT(backup_id,name) DO UPDATE SET last_rowid=excluded.last_rowid`,
        lease.id,
        name,
        last,
      );
    return this.exportBlock(
      lease,
      `database/${table}/${offset}.json`,
      { table, offset, rows, next_offset: rows.length === PAGE_SIZE ? offset + PAGE_SIZE : null },
      { table, offset, rows: rows.length, complete: rows.length < PAGE_SIZE },
    );
  }
  private listObjects(cursor: string | null): Promise<R2Objects> {
    return this.env.MAIL_STORE.list({
      ...startAt(cursor),
      limit: PAGE_SIZE,
      include: ['customMetadata', 'httpMetadata'],
    });
  }
  private async objects(lease: Lease, cursor: string | null, executor: Executor): Promise<Response> {
    if (executor === 'native') {
      const page = await this.listObjects(cursor);
      if (!this.requireReady(lease.id)) return responseError(409, 'backup_lease_expired');
      return Response.json(this.objectPage(lease, page));
    }
    const cached = this.storage.sql
      .exec<{ value: string }>(
        'SELECT value FROM backup_object_pages WHERE backup_id=? AND cursor=?',
        lease.id,
        cursor ?? '',
      )
      .toArray()[0];
    if (cached) return new Response(cached.value, { headers: { 'Content-Type': 'application/json' } });
    if (cursor !== lease.object_cursor || lease.objects_done) return responseError(409, 'object_pages_out_of_order');
    const page = await this.listObjects(cursor);
    if (!this.requireReady(lease.id)) return responseError(409, 'backup_lease_expired');
    const { objects } = this.objectPage(lease, page);
    for (const object of objects)
      this.storage.sql.exec(
        'INSERT OR REPLACE INTO backup_objects VALUES(?,?,?)',
        lease.id,
        object.key,
        canonicalJSON(object),
      );
    lease.object_cursor = page.truncated ? page.cursor : null;
    lease.objects_done = !page.truncated;
    this.save(lease);
    const value = canonicalJSON({ objects, next_cursor: lease.object_cursor, complete: lease.objects_done });
    this.storage.sql.exec('INSERT INTO backup_object_pages VALUES(?,?,?)', lease.id, cursor ?? '', value);
    return new Response(value, { headers: { 'Content-Type': 'application/json' } });
  }
  private async object(lease: Lease, key: string): Promise<Response> {
    const saved = this.storage.sql
      .exec<{ metadata: string }>('SELECT metadata FROM backup_objects WHERE backup_id=? AND key=?', lease.id, key)
      .toArray()[0];
    if (!saved) return responseError(404, 'object_not_in_snapshot');
    const expected = JSON.parse(saved.metadata) as SnapshotObject,
      object = await this.env.MAIL_STORE.get(key, { onlyIf: { etagMatches: expected.etag } });
    if (!object || !('body' in object) || object.size !== expected.size || !this.requireReady(lease.id))
      return responseError(409, 'snapshot_object_changed');
    return new Response(object.body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(object.size),
        ETag: object.httpEtag,
      },
    });
  }
  /** Whether a remote verifier's receipt proves this snapshot: the same completeness checks as the manifest export,
   * then the receipt's fields and its MAC. Possession of BACKUP_TOKEN alone is not proof. */
  private async receiptProves(lease: Lease, manifestHash: string, input: Body): Promise<BackupReceipt | null> {
    const receipt = receiptOf(input.receipt);
    const ready = await this.fetch(new Request(`https://coordinator/backup/manifest?backup_id=${lease.id}`));
    if (
      !ready?.ok ||
      !receipt ||
      input.manifest_sha256 !== manifestHash ||
      receipt.backup_id !== lease.id ||
      receipt.manifest_sha256 !== manifestHash ||
      receipt.remote_locator.length < 1 ||
      receipt.remote_locator.length > 1024
    )
      return null;
    const verifiedAt = Date.parse(receipt.verified_at);
    if (!Number.isFinite(verifiedAt) || verifiedAt < Date.parse(lease.created_at) || verifiedAt > Date.now() + 60_000)
      return null;
    if (
      !(await verifyBackupReceipt(this.env, receipt, typeof input.receipt_mac === 'string' ? input.receipt_mac : '')) ||
      !this.requireReady(lease.id)
    )
      return null;
    return receipt;
  }
  private async finish(lease: Lease, input: Body): Promise<Response> {
    const manifest = await this.manifest(lease);
    const receipt = await this.receiptProves(lease, manifest.hash, input);
    if (!receipt) return responseError(409, 'remote_verification_required');
    // The authoritative commit is synchronous while the lease is valid.
    // D1 is only a retryable status index and cannot make an expired lease
    // appear successful if it responds after the expiry boundary.
    lease.state = 'remote_verified';
    lease.manifest_sha256 = manifest.hash;
    lease.remote_locator = receipt.remote_locator;
    lease.verified_at = receipt.verified_at;
    lease.receipt_sync_pending = true;
    this.save(lease);
    await this.syncReceipt();
    return Response.json({
      backup_id: lease.id,
      state: lease.state,
      manifest_sha256: manifest.hash,
      receipt_sync_pending: this.current()?.receipt_sync_pending ?? false,
    });
  }
}

import { DurableObject } from 'cloudflare:workers';
import type { Env, Job } from './types.ts';
import { handleDeliveryRequest, runJob, runMaintenance, markInterruptedJob } from './pipeline.ts';
import { CapacityLedger, MAX_PARSE_EXTRA_BYTES } from './capacity.ts';
import { BackupState, readIntakePolicy, type IntakePolicy } from './backup-state.ts';
import { OpsGuardStore } from './ops-guard.ts';
import { OpRunStore } from './ops-catalog.ts';
import { retryFacts, retryFailedDeliveries, retryTarget } from './ops-retry.ts';
import { withDependencies } from './dependencies.ts';
import { NativeBackupRunner } from './native-backup-runner.ts';
import { NativeRestore } from './native-restore.ts';
import {
  intakeFacts,
  prepareIntake,
  pruneIntake,
  readIntakeSender,
  recordRefusal,
  untrustedRefusal,
  type IntakeSender,
  type Refusal,
} from './intake.ts';
import {
  recordNewest,
  retentionDue,
  retentionHold,
  runRetention,
  runSecondCopy,
  secondCopyDue,
  secondCopyFacts,
} from './second-copy.ts';

const DAY = 86400000;
/** A job given up on is worth a line on every page this long; after that the setup page still counts it. */
const FAILED_RECENT_MS = 7 * DAY;
const WAIT = 30_000;
/** What a coordinator that is being restored answers; it takes everything else once its rows are back. */
const WHILE_RESTORING = new Set(['GET /status', 'GET /ops/status', 'GET /ops/pause', 'GET /ops/run']);
interface StoredJob {
  [key: string]: SqlStorageValue;
  id: string;
  payload: string;
  due: number;
  attempts: number;
  created: number;
  error: string | null;
  failed: number;
  version: number;
  run_started: number | null;
  crashes: number;
}
function jobID(job: Job): string {
  return job.type === 'parse' ? `parse:${job.key}` : `deliver:${job.eventID}`;
}
/** A change of the capacity ledger as /capacity/reserve, /capacity/settle and /capacity/release take it. */
interface CapacityChange {
  key: string;
  bytes: number;
  legacy: number;
  releaseKey: string | undefined;
}
/** The change a request body describes, checked: a key of 1-512 characters, byte counts that are safe non-negative
 * integers (0 when absent) and an optional release key of at most 512 characters. */
function capacityChange(input: {
  key?: unknown;
  bytes?: unknown;
  legacy_bytes?: unknown;
  release_key?: unknown;
}): CapacityChange | null {
  const { key, release_key } = input;
  const bytes = input.bytes ?? 0,
    legacy = input.legacy_bytes ?? 0;
  const count = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (typeof key !== 'string' || key.length < 1 || key.length > 512 || !count(bytes) || !count(legacy)) return null;
  if (release_key !== undefined && (typeof release_key !== 'string' || release_key.length > 512)) return null;
  return { key, bytes, legacy, releaseKey: release_key };
}
function validJob(value: unknown): value is Job {
  if (!value || typeof value !== 'object') return false;
  const job = value as Record<string, unknown>;
  return (
    (job.type === 'parse' && typeof job.key === 'string' && /^raw\/[0-9a-f-]{36}\.eml$/i.test(job.key)) ||
    (job.type === 'deliver' && typeof job.eventID === 'string' && /^[0-9a-f-]{36}$/i.test(job.eventID))
  );
}
/** A SQLite-backed Durable Object is the durable scheduler, not the content DB.
 * Only alarms perform background work. fetch records intents or wakes it, and creates the delivery a Worker request
 * asks for (/deliveries/create), one at a time.
 * The newest snapshot's second copy (second-copy.ts) takes an Alarm invocation only when nothing else is due, and its
 * rolling retention one only when the copy has nothing to do either. */
export class MailCoordinator extends DurableObject<Env> {
  private running = false;
  private businessRunning = false;
  private readonly capacity: CapacityLedger;
  private readonly backup: BackupState;
  private readonly nativeBackup: NativeBackupRunner;
  private readonly restore: NativeRestore;
  private readonly ops: OpsGuardStore;
  private readonly opRuns: OpRunStore;
  constructor(state: DurableObjectState, bindings: Env) {
    const env = withDependencies(bindings);
    super(state, env);
    state.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,payload TEXT NOT NULL,due INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,error TEXT,failed INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1,run_started INTEGER,crashes INTEGER NOT NULL DEFAULT 0)`,
    );
    const columns = new Set(
      state.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(jobs)')
        .toArray()
        .map((column) => column.name),
    );
    for (const [name, definition] of [
      ['version', 'INTEGER NOT NULL DEFAULT 1'],
      ['run_started', 'INTEGER'],
      ['crashes', 'INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      if (!columns.has(name)) state.storage.sql.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${definition}`);
    }
    state.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS ingress_reservations(id TEXT PRIMARY KEY,day TEXT NOT NULL,size INTEGER NOT NULL)',
    );
    state.storage.sql.exec('CREATE INDEX IF NOT EXISTS ingress_day ON ingress_reservations(day)');
    // The sender class, refusal counts and silence clock of intake.ts.
    prepareIntake(state.storage);
    state.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_due ON jobs(failed,due)');
    // Picking the next job reads one row instead of sorting every due job by id.
    state.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_due_id ON jobs(failed,due,id)');
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS control(id INTEGER PRIMARY KEY,value INTEGER NOT NULL)');
    state.storage.sql.exec('INSERT OR IGNORE INTO control(id,value) VALUES(1,?)', Date.now() + DAY);
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS intake_control(id INTEGER PRIMARY KEY,value INTEGER NOT NULL)');
    state.storage.sql.exec('INSERT OR IGNORE INTO intake_control VALUES(1,0)');
    state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ingest_uploads(key TEXT PRIMARY KEY,seq INTEGER UNIQUE NOT NULL,
      status TEXT NOT NULL,policy TEXT NOT NULL,created INTEGER NOT NULL,settled INTEGER)`);
    // Backup status (read by every repair pass) counts only unsettled uploads,
    // not the whole intake history kept after a completed snapshot.
    state.storage.sql.exec('CREATE INDEX IF NOT EXISTS ingest_uploads_status ON ingest_uploads(status,seq)');
    this.capacity = new CapacityLedger(state.storage, env);
    this.restore = new NativeRestore(state.storage, env, this.capacity);
    // A snapshot's cut waits for alarm work and for a retry_failed_deliveries pass writing D1 (ops-catalog.ts).
    this.backup = new BackupState(state.storage, env, () => this.businessRunning || this.opRuns.writing());
    this.nativeBackup = new NativeBackupRunner(state.storage, env, this.backup, (end) => {
      this.opRuns.finishBackupNow(end.opRunID, end, Date.now());
    });
    this.ops = new OpsGuardStore(state.storage.sql);
    this.opRuns = new OpRunStore(state.storage, {
      backupNow: {
        facts: () => {
          const runner = this.nativeBackup.manualState();
          return {
            maintenance: this.env.MAINTENANCE_MODE === 'true',
            configured: !!this.env.BACKUP_STORE,
            enabled: this.env.NATIVE_BACKUP_ENABLED === 'true',
            active: runner.active || this.backup.paused(),
            manualRequired: runner.manualRequired,
          };
        },
        lastComplete: () => this.lastCompleteBackupAt(),
        start: (runID) => {
          this.nativeBackup.startManual(runID);
        },
        progress: (runID) => this.nativeBackup.manualProgress(runID),
      },
      retryFailed: {
        facts: () => retryFacts(this.env, this.backup.paused(), this.opRuns.pause(Date.now()) !== null),
        target: (now) => retryTarget(this.env, now),
        retry: (now) => retryFailedDeliveries(this.env, now),
        // Due at once; the job itself waits for the target's and the global rate.
        enqueue: (eventIDs) => {
          for (const eventID of eventIDs) this.insert({ type: 'deliver', eventID });
        },
      },
      pauseSending: {
        maintenance: () => this.env.MAINTENANCE_MODE === 'true',
        // The next repair pass (the next alarm) schedules the deliveries the hold left without a job.
        ended: () => {
          this.ctx.storage.sql.exec('UPDATE control SET value=? WHERE id=1', Date.now());
        },
      },
    });
  }
  /** backup_now's recent_backup rule: D1's last_backup_at (what ops status reports as last_backup_at) or a verified
   * lease whose time is not copied there yet. One D1 read. */
  private async lastCompleteBackupAt(): Promise<number | null> {
    const lease = this.backup.current();
    const row = await this.env.DB.prepare('SELECT last_backup_at FROM app_settings WHERE id=1').first<{
      last_backup_at: string | null;
    }>();
    const times = [row?.last_backup_at, lease?.state === 'remote_verified' ? lease.verified_at : null]
      .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
      .filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
  }
  /** The second copy's state: the object's key-value storage, outside every table a snapshot exports. */
  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }
  /** A snapshot runs (between its ticks too) or holds its lease: the second copy waits. */
  private copyHeld(): boolean {
    return this.backup.paused() || this.nativeBackup.manualState().active;
  }
  /** A job or the maintenance pass is due: the Alarm does that, not a copy step. */
  private businessDue(now: number): boolean {
    const maintenance = this.ctx.storage.sql
      .exec<{ value: number }>('SELECT value FROM control WHERE id=1')
      .one().value;
    return (
      maintenance <= now ||
      this.ctx.storage.sql.exec('SELECT 1 FROM jobs WHERE failed=0 AND due<=? LIMIT 1', now).toArray().length > 0
    );
  }
  private insert(job: Job, time = Date.now()): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO jobs(id,payload,due,created) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET due=min(jobs.due,excluded.due),version=jobs.version+1,crashes=CASE WHEN jobs.failed=1 THEN 0 ELSE jobs.crashes END,failed=0,error=NULL`,
      jobID(job),
      JSON.stringify(job),
      time,
      Date.now(),
    );
  }
  private async schedule(): Promise<void> {
    if (this.restore.holds()) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, this.restore.due()));
      return;
    }
    const job = this.ctx.storage.sql.exec<{ due: number | null }>('SELECT min(due) due FROM jobs WHERE failed=0').one();
    const maintenance = this.ctx.storage.sql
      .exec<{ value: number }>('SELECT value FROM control WHERE id=1')
      .one().value;
    const receiptRetry = this.backup.current()?.receipt_sync_pending ? Date.now() + 60_000 : Number.POSITIVE_INFINITY;
    const nativeDue = this.nativeBackup.nextWake() ?? Number.POSITIVE_INFINITY;
    // pause_sending's end (passed or not): that alarm clears it and makes the held deliveries due again.
    const pauseEnd = this.opRuns.pauseEnd() ?? Number.POSITIVE_INFINITY;
    // A held snapshot's lease end (nextExpiry: null unless one is active).
    const expiry = this.env.MAINTENANCE_MODE === 'true' ? null : this.backup.nextExpiry();
    const due =
      this.env.MAINTENANCE_MODE === 'true'
        ? Date.now() + DAY
        : expiry !== null
          ? Math.min(expiry, nativeDue)
          : Math.min(
              job.due ?? maintenance,
              maintenance,
              receiptRetry,
              nativeDue,
              pauseEnd,
              secondCopyDue(this.env, this.kv, this.copyHeld()),
              retentionDue(this.env, this.kv, this.copyHeld()),
            );
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, due));
  }
  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (this.restore.holds()) {
      // Nobody has to know that a new account restores itself: whoever asks it first starts its Alarm.
      if ((await this.ctx.storage.getAlarm()) === null) await this.schedule();
      if (!WHILE_RESTORING.has(`${request.method} ${path}`))
        return Response.json({ error: { code: 'restore_running' } }, { status: 503 });
    }
    if ((path === '/mutation/begin' || path === '/backup/begin') && !(await this.capacityReady(1000)))
      return new Response(null, { status: 503 });
    const backup = (await this.nativeBackupRoute(request, path)) ?? (await this.backupRoute(request, path));
    if (backup) return backup;
    if (path.startsWith('/capacity/')) return this.capacityRoute(request, path);
    const route = `${request.method} ${path}`;
    switch (route) {
      case 'POST /ingest/settle':
        return this.settleIngest(request);
      case 'POST /reserve-ingest':
        return this.reserveIngest(request);
      case 'POST /enqueue': {
        if (Number(request.headers.get('Content-Length') || 0) > 1024) return new Response(null, { status: 413 });
        const input: unknown = await request.json();
        if (!validJob(input)) return new Response(null, { status: 400 });
        this.insert(input);
        await this.schedule();
        return new Response(null, { status: 204 });
      }
      case 'POST /wake':
        this.ctx.storage.sql.exec('UPDATE control SET value=? WHERE id=1', Date.now());
        await this.schedule();
        return new Response(null, { status: 204 });
      case 'GET /status':
        return this.statusResponse();
    }
    // An owner's send, resend or connection test, or a canary: the Worker's request waits for the event ID.
    if (path === '/deliveries/create') return handleDeliveryRequest(this.env, request);
    return (await this.opsRoute(request, route)) ?? new Response(null, { status: 404 });
  }
  /** Initializes the capacity ledger; when it cannot, an Alarm retries it after `retryMS` and this answers false. */
  private async capacityReady(retryMS: number): Promise<boolean> {
    try {
      await this.capacity.initialize();
      return true;
    } catch {
      await this.ctx.storage.setAlarm(Date.now() + retryMS);
      return false;
    }
  }
  private async nativeBackupRoute(request: Request, path: string): Promise<Response | null> {
    if (path === '/backup/native/status' && request.method === 'GET')
      return Response.json({ version: 2, ...this.nativeBackup.status() });
    if (path !== '/backup/native/run' || request.method !== 'POST') return null;
    const value = await request.json<{ version?: unknown; request_id?: unknown }>();
    if (value.version !== 2 || typeof value.request_id !== 'string')
      return Response.json({ error: { code: 'invalid_native_backup_request' } }, { status: 400 });
    try {
      const result = this.nativeBackup.requestRun(value.request_id);
      await this.schedule();
      return Response.json(result, { status: 202 });
    } catch {
      return Response.json({ error: { code: 'invalid_native_backup_request' } }, { status: 400 });
    }
  }
  /** The snapshot coordinator's routes (backup-state.ts); its status carries the native runner's too. */
  private async backupRoute(request: Request, path: string): Promise<Response | null> {
    const backupResponse = await this.backup.fetch(request);
    if (!backupResponse) return null;
    await this.schedule();
    if (path === '/backup/status' && backupResponse.ok)
      return Response.json({
        ...(await backupResponse.json<Record<string, unknown>>()),
        native: this.nativeBackup.status(),
      });
    return backupResponse;
  }
  private async capacityRoute(request: Request, path: string): Promise<Response> {
    try {
      await this.capacity.initialize();
      if (path === '/capacity/reconcile' && request.method === 'POST') {
        if (
          this.backup.paused() ||
          this.backup.status().active_writers ||
          this.ctx.storage.sql.exec<{ n: number }>('SELECT count(*) n FROM jobs WHERE run_started IS NOT NULL').one().n
        )
          return new Response(null, { status: 409 });
        return Response.json(await this.capacity.reconcileAbandoned());
      }
      if (path === '/capacity/status' && request.method === 'GET') return Response.json(this.capacity.snapshot());
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const change = capacityChange(
        await request.json<{ key?: unknown; bytes?: unknown; legacy_bytes?: unknown; release_key?: unknown }>(),
      );
      if (!change) return new Response(null, { status: 400 });
      const accepted = this.ctx.storage.transactionSync(() => this.changeCapacity(path, change));
      return new Response(null, { status: accepted ? 204 : 429 });
    } catch {
      await this.ctx.storage.setAlarm(Date.now() + 5000);
      return new Response(null, { status: 503 });
    }
  }
  /** A reservation, settlement or release of the capacity ledger; answers whether it was accepted. */
  private changeCapacity(path: string, change: CapacityChange): boolean {
    const { key, bytes, legacy, releaseKey } = change;
    if (path === '/capacity/reserve') return this.capacity.reserve(key, bytes);
    if (path === '/capacity/settle') return this.capacity.settle(key, bytes, legacy, releaseKey);
    if (path === '/capacity/release') {
      this.capacity.release(key, legacy);
      this.ctx.storage.sql.exec(
        "UPDATE ingest_uploads SET status='deleted',settled=? WHERE key=? AND status='uploading'",
        Date.now(),
        key,
      );
      return true;
    }
    return false;
  }
  private async settleIngest(request: Request): Promise<Response> {
    const input = await request.json<{ key?: unknown; saved?: unknown }>();
    const { key, saved } = input;
    if (typeof key !== 'string' || typeof saved !== 'boolean') return new Response(null, { status: 400 });
    const upload = this.ctx.storage.sql
      .exec<{ seq: number; status: string }>('SELECT seq,status FROM ingest_uploads WHERE key=?', key)
      .toArray()[0];
    if (!upload) return new Response(null, { status: 404 });
    if (upload.status !== 'uploading') return new Response(null, { status: 204 });
    const object = await this.env.MAIL_STORE.head(key);
    if (object && object.customMetadata?.ingest_seq !== String(upload.seq)) return new Response(null, { status: 409 });
    if (saved && !object) return new Response(null, { status: 503 });
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE ingest_uploads SET status=?,settled=? WHERE key=? AND status='uploading'",
        object ? 'saved' : 'failed',
        Date.now(),
        key,
      );
      if (!object) this.capacity.release(key, 0);
    });
    await this.schedule();
    return new Response(null, { status: 204 });
  }
  /** The intake policy new mail records: a snapshot's frozen one, else the settings' (archive if they cannot be read). */
  private async intakePolicy(): Promise<IntakePolicy> {
    let policy = this.backup.frozenPolicy();
    if (!policy) {
      try {
        policy = await readIntakePolicy(this.env);
      } catch {
        policy = {
          mode: 'archive',
          revision: '',
          policy_error: 'policy_unavailable',
          lifecycle_policy_version: null,
          raw_retention_days: null,
          content_retention_days: null,
          ledger_retention_days: null,
        };
      }
    }
    // A snapshot may have acquired its cut while this D1 read yielded.
    return this.backup.frozenPolicy() ?? policy;
  }
  /** Reserves today's intake quota and the capacity for one raw object, sequences its upload and queues its parse;
   * a repeated reservation of the same object answers as the first did. Answers why it refused (a repeat that does
   * not match the first is a `conflict`), or null when the object is reserved. */
  private reserveUpload(
    key: string,
    size: number,
    limits: { day: string; count: number; bytes: number; policy: IntakePolicy; sender: IntakeSender },
  ): Refusal | 'conflict' | null {
    const { day, sender } = limits;
    const old = this.ctx.storage.sql
      .exec<{ size: number }>('SELECT size FROM ingress_reservations WHERE id=?', key)
      .toArray()[0];
    if (old)
      return old.size === size &&
        this.ctx.storage.sql.exec<{ status: string }>('SELECT status FROM ingest_uploads WHERE key=?', key).toArray()[0]
          ?.status !== 'failed'
        ? null
        : 'conflict';
    const usage = this.ctx.storage.sql
      .exec<{ count: number; bytes: number }>(
        'SELECT count(*) count,COALESCE(sum(size),0) bytes FROM ingress_reservations WHERE day=?',
        day,
      )
      .one();
    if (usage.count >= limits.count || usage.bytes + size > limits.bytes) return 'daily_limit';
    const held = untrustedRefusal(this.ctx.storage.sql, this.env, { day, sender, size }, this.capacity.snapshot());
    if (held) return held;
    if (!this.capacity.reserve(key, size + MAX_PARSE_EXTRA_BYTES)) return 'capacity';
    this.ctx.storage.sql.exec(
      'INSERT INTO ingress_reservations(id,day,size,cls,auth,sender) VALUES(?,?,?,?,?,?)',
      key,
      day,
      size,
      sender.senderClass,
      sender.auth,
      sender.hash || null,
    );
    this.ctx.storage.sql.exec('UPDATE intake_control SET value=value+1 WHERE id=1');
    const seq = this.ctx.storage.sql.exec<{ value: number }>('SELECT value FROM intake_control WHERE id=1').one().value;
    this.ctx.storage.sql.exec(
      "INSERT INTO ingest_uploads(key,seq,status,policy,created) VALUES(?,?,'uploading',?,?)",
      key,
      seq,
      JSON.stringify(limits.policy),
      Date.now(),
    );
    this.insert({ type: 'parse', key });
    return null;
  }
  private async reserveIngest(request: Request): Promise<Response> {
    const input = await request.json<{ key?: unknown; size?: unknown } & Record<string, unknown>>();
    const { key, size } = input;
    if (
      typeof key !== 'string' ||
      !validJob({ type: 'parse', key }) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 25 * 1024 * 1024
    )
      return new Response(null, { status: 400 });
    const count = Number(this.env.INGEST_DAILY_MESSAGE_LIMIT ?? 300),
      bytes = Number(this.env.INGEST_DAILY_BYTE_LIMIT ?? 256 * 1024 * 1024);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(bytes) || bytes < 1)
      return new Response(null, { status: 503 });
    if (!(await this.capacityReady(1000))) return new Response(null, { status: 503 });
    const policy = await this.intakePolicy();
    const day = new Date().toISOString().slice(0, 10);
    const sender = readIntakeSender(input);
    const refused = this.ctx.storage.transactionSync(() =>
      this.reserveUpload(key, size, { day, count, bytes, policy, sender }),
    );
    if (refused) {
      if (refused !== 'conflict') recordRefusal(this.ctx.storage.sql, day, refused);
      // 403: untrusted mail's own share is used up (INGEST_SENDER_POLICY enforce); the handler refuses it for good.
      return new Response(null, { status: refused === 'sender_limit' ? 403 : 429 });
    }
    await this.schedule();
    const upload = this.ctx.storage.sql
      .exec<{ seq: number; policy: string }>('SELECT seq,policy FROM ingest_uploads WHERE key=?', key)
      .toArray()[0];
    if (!upload) return new Response(null, { status: 503 });
    return Response.json({ ingest_seq: upload.seq, ...(JSON.parse(upload.policy) as IntakePolicy) });
  }
  /** A request body's JSON, or undefined when it is not JSON. */
  private async bodyOf(request: Request): Promise<unknown> {
    try {
      const value: unknown = await request.json();
      return value;
    } catch {
      return undefined;
    }
  }
  /** contracts/ops-v1 and ops.catalog.v1: reached only through the Ops entrypoint (ops-core.ts), never from a public
   * route. Null for any other route. */
  private async opsRoute(request: Request, route: string): Promise<Response | null> {
    const tooLarge = () => Number(request.headers.get('Content-Length') || 0) > 1024;
    switch (route) {
      case 'POST /ops/guard': {
        if (tooLarge()) return new Response(null, { status: 413 });
        const input = await this.bodyOf(request);
        if (input === undefined) return new Response(null, { status: 400 });
        try {
          return Response.json(this.ops.set(input, Date.now()));
        } catch (error) {
          return new Response(null, {
            status: error instanceof Error && error.message === 'invalid_input' ? 400 : 503,
          });
        }
      }
      case 'GET /ops/status':
        return Response.json(this.opsStatus());
      // pause_sending's hold, for the owner API's and the canary's views of a held delivery (api-common.ts, ops-core.ts).
      case 'GET /ops/pause':
        return Response.json({ until: this.opRuns.pause(Date.now())?.until ?? null });
      // ops.catalog.v1: the same, through the Ops entrypoint's runOp and getOpRun (ops-catalog.ts).
      case 'POST /ops/runs': {
        if (tooLarge()) return new Response(null, { status: 413 });
        const input = await this.bodyOf(request);
        if (input === undefined) return new Response(null, { status: 400 });
        try {
          const run = await this.opRuns.run(input, Date.now());
          await this.schedule();
          return Response.json(run);
        } catch (error) {
          return new Response(null, {
            status: error instanceof Error && error.message === 'invalid_input' ? 400 : 503,
          });
        }
      }
      case 'GET /ops/run': {
        const run = this.opRuns.read(new URL(request.url).searchParams.get('run_id') ?? '', Date.now());
        return run ? Response.json(run) : new Response(null, { status: 404 });
      }
      default:
        return null;
    }
  }
  private async statusResponse(): Promise<Response> {
    const restoring = this.restore.holds();
    if (!restoring && !this.capacity.snapshot().initialized) await this.capacityReady(5000);
    // sum() over no jobs is NULL.
    const stats = this.ctx.storage.sql
      .exec<{ pending: number | null; failed: number | null; failed_recent: number | null; oldest: number | null }>(
        `SELECT sum(CASE WHEN failed=0 THEN 1 ELSE 0 END) pending,sum(failed) failed,
          sum(failed=1 AND created>=?) failed_recent,min(created) oldest FROM jobs`,
        Date.now() - FAILED_RECENT_MS,
      )
      .one();
    const { policy: _policy, ...backup } = this.backup.status();
    let nextAlarm = await this.ctx.storage.getAlarm();
    if (((stats.pending ?? 0) > 0 || this.nativeBackup.nextWake() !== null) && nextAlarm === null) {
      await this.schedule();
      nextAlarm = await this.ctx.storage.getAlarm();
    }
    return Response.json({
      pending: stats.pending ?? 0,
      failed: stats.failed ?? 0,
      failed_recent: stats.failed_recent ?? 0,
      oldest: stats.oldest,
      next_alarm: nextAlarm,
      restoring,
      backup,
      capacity: this.capacity.snapshot(),
    });
  }
  /** DO-only reads, each bounded: two index counts capped at 10,000 rows, O(1) capacity totals,
   * today's intake reservations (at most INGEST_DAILY_MESSAGE_LIMIT rows, twice: intake.ts counts them by class), today's
   * refusals, the newest saved upload (one index probe) and the second copy's key-value state. No D1 and no R2. */
  private opsStatus() {
    const now = Date.now(),
      day = new Date(now).toISOString().slice(0, 10);
    const count = (failed: number) =>
      this.ctx.storage.sql
        .exec<{ n: number }>('SELECT count(*) n FROM (SELECT 1 FROM jobs WHERE failed=? LIMIT 10000)', failed)
        .one().n;
    const ingest = this.ctx.storage.sql
      .exec<{ messages: number; bytes: number }>(
        'SELECT count(*) messages,COALESCE(sum(size),0) bytes FROM ingress_reservations WHERE day=?',
        day,
      )
      .one();
    const capacity = this.capacity.snapshot();
    const pause = this.opRuns.pause(now);
    return {
      jobs_pending: count(0),
      jobs_failed: count(1),
      backup_active: this.backup.paused(),
      capacity: capacity.initialized ? { used_bytes: capacity.used_bytes, limit_bytes: capacity.limit_bytes } : null,
      ingest_today: { messages: ingest.messages, bytes: ingest.bytes },
      intake: intakeFacts(this.ctx.storage.sql, day),
      guard: this.ops.read(now),
      pause: pause ? { until: pause.until, since: pause.since } : null,
      jobs: this.nativeBackup.reports(now),
      second_copy: secondCopyFacts(this.env, this.kv),
      second_copy_retention: retentionHold(this.env, this.kv, now),
      restore: this.restore.facts(),
    };
  }
  override async alarm(): Promise<void> {
    if (this.running) {
      await this.ctx.storage.setAlarm(Date.now() + WAIT);
      return;
    }
    this.running = true;
    try {
      await this.alarmStep();
    } finally {
      this.businessRunning = false;
      this.running = false;
    }
  }
  /** One Alarm's work: a step of a restore, and then nothing else; or the ledger and the receipt index, then at most
   * one of a snapshot tick, a second-copy or retention step, the maintenance pass or one due job. */
  private async alarmStep(): Promise<void> {
    if (this.restore.holds()) {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      await this.restore.step(Date.now());
      await this.schedule();
      return;
    }
    if (!(await this.capacityReady(5000))) return;
    await this.backup.syncReceipt();
    const ticked = await this.nativeBackup.tick();
    // A snapshot that just completed is the second copy's newest (second-copy.ts), once the copy is bound.
    if (this.env.BACKUP_COPIES) recordNewest(this.kv, this.nativeBackup.completed());
    if (ticked || this.backup.paused()) {
      await this.schedule();
      return;
    }
    if (this.env.MAINTENANCE_MODE === 'true') {
      await this.ctx.storage.setAlarm(Date.now() + DAY);
      return;
    }
    // pause_sending's hold has ended by itself: the repair pass below schedules the deliveries it left without a job.
    if (this.opRuns.expirePause(Date.now()))
      this.ctx.storage.sql.exec('UPDATE control SET value=? WHERE id=1', Date.now());
    if (await this.copyStep(Date.now())) return;
    this.businessRunning = true;
    // This watchdog is durable before any external call. Isolate termination
    // or an exhausted CPU budget cannot leave an accepted job unscheduled.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    if (await this.maintenanceStep()) return;
    const job = this.ctx.storage.sql
      .exec<StoredJob>('SELECT * FROM jobs WHERE failed=0 AND due<=? ORDER BY due,id LIMIT 1', Date.now())
      .toArray()[0];
    if (job && (await this.runDueJob(job))) return;
    await this.schedule();
  }
  /** A step of the newest snapshot's second copy, in an invocation of its own and only when no job and no
   * maintenance pass is due: it never takes a due job's Alarm, and a job due meanwhile waits at most for this one
   * step. It reads BACKUP_STORE and calls BackupObjects, no D1. Else a step of the copy's rolling retention, likewise,
   * and only once the copy has nothing to do (second-copy.ts). Answers whether a step ran. */
  private async copyStep(now: number): Promise<boolean> {
    let step: (() => Promise<unknown>) | null = null;
    if (secondCopyDue(this.env, this.kv, this.copyHeld()) <= now && !this.businessDue(now))
      step = () => runSecondCopy(this.env, this.kv, now, false);
    else if (retentionDue(this.env, this.kv, this.copyHeld()) <= now && !this.businessDue(now))
      step = () => runRetention(this.env, this.kv, now);
    if (step === null) return false;
    await this.ctx.storage.setAlarm(now + 60_000);
    try {
      await step();
    } catch {
      /* its state stays; the next step is due again */
    }
    await this.schedule();
    return true;
  }
  /** The maintenance pass, when it is due. Answers true when it ran (and scheduled the next Alarm). */
  private async maintenanceStep(): Promise<boolean> {
    const maintenance = this.ctx.storage.sql
      .exec<{ value: number }>('SELECT value FROM control WHERE id=1')
      .one().value;
    if (maintenance > Date.now()) return false;
    try {
      const maintenanceResult = await runMaintenance(this.env, this.ops.deferral(Date.now()));
      for (const job of maintenanceResult.jobs) this.insert(job);
      const kept = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
      this.ctx.storage.sql.exec('DELETE FROM ingress_reservations WHERE day<?', kept);
      pruneIntake(this.ctx.storage.sql, kept);
      this.ctx.storage.sql.exec(
        'UPDATE control SET value=? WHERE id=1',
        Date.now() + (maintenanceResult.nextDelayMS ?? (maintenanceResult.continueSoon ? 10 * 60_000 : DAY)),
      );
      // Maintenance and message processing have separate invocations so their
      // D1/R2 calls stay within the Free plan's per-invocation query budget.
      await this.schedule();
      return true;
    } catch {
      this.ctx.storage.sql.exec('UPDATE control SET value=? WHERE id=1', Date.now() + 300_000);
      return false;
    }
  }
  /** Counts a run the isolate did not finish. Answers true when it was a parse's third, which fails the job. */
  private async crashLimited(job: StoredJob, parsed: Job): Promise<boolean> {
    job.crashes++;
    this.ctx.storage.sql.exec('UPDATE jobs SET crashes=? WHERE id=?', job.crashes, job.id);
    if (parsed.type !== 'parse' || job.crashes < 3) return false;
    await markInterruptedJob(this.env, parsed);
    this.ctx.storage.sql.exec(
      "UPDATE jobs SET failed=1,run_started=NULL,error='processing_interrupted_limit' WHERE id=? AND version=?",
      job.id,
      job.version,
    );
    return true;
  }
  /** Runs one due job. Answers true when it already scheduled the next Alarm. */
  private async runDueJob(job: StoredJob): Promise<boolean> {
    try {
      const parsed = JSON.parse(job.payload) as Job;
      if (job.run_started !== null && (await this.crashLimited(job, parsed))) {
        await this.schedule();
        return true;
      }
      this.ctx.storage.sql.exec('UPDATE jobs SET run_started=?,attempts=attempts+1 WHERE id=?', Date.now(), job.id);
      // Sending waits while pause_sending holds it, as for FORCE_SEND_PAUSED (deliverJob).
      const retry = await runJob(this.env, parsed, job.attempts, this.opRuns.pause(Date.now()) !== null);
      this.ctx.storage.sql.exec('UPDATE jobs SET run_started=NULL WHERE id=?', job.id);
      await this.settleJob(job, parsed, retry);
    } catch {
      // Infrastructure errors are safe retry; do not log mail, URLs, tokens
      // or exception text supplied by a remote system.
      const delay = Math.min(6 * 3600_000, WAIT * Math.pow(2, Math.min(job.attempts, 10)));
      this.ctx.storage.sql.exec('UPDATE jobs SET run_started=NULL WHERE id=?', job.id);
      this.ctx.storage.sql.exec(
        "UPDATE jobs SET due=?,error='processing_unavailable' WHERE id=? AND version=?",
        Date.now() + delay,
        job.id,
        job.version,
      );
    }
    return false;
  }
  /** After a run: done, failed for good (an upload never saved, an event never published, both after a day) or due
   * again at `retry`. */
  private async settleJob(job: StoredJob, parsed: Job, retry: number | null): Promise<void> {
    if (retry === null) {
      this.ctx.storage.sql.exec('DELETE FROM jobs WHERE id=? AND version=?', job.id, job.version);
      return;
    }
    if (parsed.type === 'parse' && Date.now() - job.created > DAY && !(await this.env.MAIL_STORE.head(parsed.key))) {
      // A pre-registered upload which never completed is not an accepted
      // message. Keep a small diagnostic instead of retrying it forever.
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "UPDATE jobs SET failed=1,error='raw_not_saved' WHERE id=? AND version=?",
          job.id,
          job.version,
        );
        this.ctx.storage.sql.exec(
          "UPDATE ingest_uploads SET status='failed',settled=? WHERE key=? AND status='uploading'",
          Date.now(),
          parsed.key,
        );
        this.capacity.release(parsed.key, 0);
      });
      return;
    }
    if (
      parsed.type === 'deliver' &&
      Date.now() - job.created > DAY &&
      !(await this.env.DB.prepare('SELECT event_id FROM deliveries WHERE event_id=?').bind(parsed.eventID).first())
    ) {
      this.ctx.storage.sql.exec(
        "UPDATE jobs SET failed=1,error='delivery_not_published' WHERE id=? AND version=?",
        job.id,
        job.version,
      );
      return;
    }
    this.ctx.storage.sql.exec(
      'UPDATE jobs SET due=?,error=NULL WHERE id=? AND version=?',
      Math.max(Date.now() + 1000, retry),
      job.id,
      job.version,
    );
  }
}

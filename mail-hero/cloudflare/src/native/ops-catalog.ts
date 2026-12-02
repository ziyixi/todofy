/** ops.catalog.v1 for Mail Hero (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on the
 * `Ops` entrypoint (ops.ts) next to ops-v1, capability `op_catalog`. Kept free of `cloudflare:workers` so Node tests
 * import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only. The run ledger is MailCoordinator SQLite
 * (`ops_runs`), beside the backup request ledger: not D1, never in a backup. A run is idempotent per run_id while it is
 * kept (a started run 30 days, a refused one a day): the same input answers the same run (a refused one too), another
 * input is refused with `run_id_reused`.
 *
 * Mail Hero offers three operations. `backup_now` (no target, no until): one native snapshot now, the daily backup's run
 * (native-backup-runner.ts) marked manual. Like the daily one it holds Mail Hero's write lease for up to 30 minutes:
 * parsing, delivery, cleanup and owner writes wait while it copies, and new mail is still received and goes into the
 * next snapshot. A manual snapshot never takes a place of the scheduled ones in the rotation: only the newest manual
 * snapshot is kept beside them (backup-retention.ts); nor does it move their daily schedule. It is refused (never
 * started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `maintenance` in maintenance mode, `backup_unconfigured` without a backup bucket;
 * - `backup_disabled` while the deployment switch `NATIVE_BACKUP_ENABLED` keeps automatic backups off: an upper bound
 *   the operation never passes (the owner's explicit request still runs one);
 * - `manual_required` while the runner waits for the owner after a structural failure: this path never clears that
 *   stop, only the owner's explicit request does;
 * - `daily_cap` when a backup_now run already started this UTC day;
 * - `busy` while another backup runs or waits for its lease;
 * - `recent_backup` when a complete backup finished less than RECENT_BACKUP_MS ago.
 * An accepted run reads `queued` until its snapshot holds the lease, `running` until it ends, then `succeeded` (counters
 * `files` and `bytes` of the verified snapshot) or `failed` (the runner's error code).
 *
 * `retry_failed_deliveries` (no target, no until) is the owner's retry of a failed delivery (api-deliveries.ts
 * RETRY_ONCE_SET), applied to at most MAX_RETRIES_PER_RUN of them in one D1 statement (ops-retry.ts): each keeps its
 * event ID, frozen payload and target revision and gets one more attempt, never a new event. Only real mail's
 * deliveries to the default target's current revision qualify, the last event of a message with nothing delivered or
 * in flight, created within the manual retry window and failed with a code a retry may fix (ops-retry.ts
 * RETRYABLE_ERRORS): structural, authentication and policy failures stay failed for the owner. Nothing pauses, but a
 * retry is the owner's single attempt, which has no route grace: a 404, 405 or redirect in answer blocks the default
 * target's revision at once until its automatic recheck six hours later, and new mail to it waits (pipeline.ts). As for
 * any route block, once its eight automatic rechecks are used up it stays blocked until the owner lifts it; a run never
 * starts on the revision's last recheck. It runs inside runOp: the answer is `succeeded` (counter `retried`) or
 * `failed` (`retry_unavailable`), and while it writes, a snapshot's cut waits for it (`writing`). It is refused (never
 * started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `maintenance` in maintenance mode; `force_send_paused` while the deployment variable FORCE_SEND_PAUSED holds
 *   sending (each hold is refused with the name of its ops-v1 signal, so the code says which one to lift);
 * - `daily_cap` when its OPERATION_TABLE count of runs already started this UTC day, a failed one included;
 * - `backup_active` while a snapshot holds Mail Hero's write lease; `busy` while another of its runs writes;
 * - after its one D1 read (retryTarget): `send_paused` (the owner's pause), `forwarding_off` (archive mode or no
 *   default target), `endpoint_paused` (the target paused or archived), `endpoint_blocked` (its current revision is
 *   blocked and no automatic recheck is due, or the recheck due is its last one, which stays with the automatic events
 *   and the owner), `nothing_to_retry` (no delivery qualifies).
 *
 * `pause_sending` (T2, no target, an until within its bound) holds consumer delivery until `until`, as
 * FORCE_SEND_PAUSED does, while intake, parsing and archiving go on: the hold sending obeys is the deployment
 * variable, the owner's pause and this one together, the strictest (contracts/ops-v1 IMPLEMENTATION.md §1). Its hold
 * lives in the coordinator's SQLite (`ops_pause`), beside the ledger: never in D1 or a backup, so a new object (a
 * restore into new resources) has none, and FORCE_SEND_PAUSED stays the hold a restore relies on. A run whose until is
 * after now holds sending until then, in place of the hold in force (last writer wins: sooner or later); a run whose
 * until is at or before now ends the hold now (counter `ended`, 1 when one was in force). Either run reads `succeeded`
 * at once, a holding one with `effect_until`. It is refused (never started) with
 * - `invalid_argument` when the input names a target or no until (this pause always ends by itself);
 * - `until_too_far` when the until is more than its untilMaxHours ahead of the coordinator's clock;
 * - `maintenance` in maintenance mode (an end too: the hold then ends by itself). */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { formatMatches, fromWireArguments, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { opsError } from './ops-guard.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** What this code holds of an operation, as mail-hero/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/ops-catalog.test.mjs compares the two): its tier and undo kind, its target kind and the longest
 * until it takes (null: it refuses one), its own runs per UTC day and who may ask (null: anyone). */
export interface OperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly target: string | null;
  readonly untilMaxHours: number | null;
  readonly perUtcDay: number | null;
  readonly via: readonly catalog.RunOpInput['via'][] | null;
}
/** The operations Mail Hero runs; any other op is refused with `unknown_op`. retry_failed_deliveries starts at most
 * four times a UTC day: with MAX_RETRIES_PER_RUN, at most 80 events a day get one more attempt, about one day of mail.
 * pause_sending holds sending for at most a day at a time: a held delivery's automatic window (7 days or 48 attempts)
 * keeps running, so a day of hold leaves it six, and the owner's 30-day retry window is untouched. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  retry_failed_deliveries: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 4, via: null },
  pause_sending: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 24, perUtcDay: null, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** A finished run is kept this long after it started; within it a repeated run_id answers the recorded run. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/** Safety bounds on the ledger within those windows, far above Home's use (the operations start at most five times a
 * day): one for started runs and one for refused runs, so a burst of refusals never blocks a run that may start. */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;
/** backup_now is refused with `recent_backup` when a complete backup finished less than this long ago. */
export const RECENT_BACKUP_MS = 20 * 3_600_000;
/** retry_failed_deliveries sets at most this many failed deliveries pending in one run (ops-retry.ts): at the default
 * target's default rate of two a minute they are sent within about ten minutes, beside new mail. */
export const MAX_RETRIES_PER_RUN = 20;

/** Whether `value` is an ops.catalog.v1 `Code`: an error code of the runner may be reported as it is. */
export function isCatalogCode(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_catalog_v1_op_catalog, 'Code', value);
}
function read<T>(parse: () => T): T {
  try { return parse(); }
  catch (error) {
    if (error instanceof WireJsonError) opsError('invalid_input');
    throw error;
  }
}
/** runOp's input read strictly with the contract's rules; anything else is invalid_input. */
export function parseRunOpInput(input: unknown): RunOpInput {
  return read(() => fromWireArguments(OpCatalogService.method.runOp, [input]));
}
/** getOpRun's run id, read the same way. */
export function parseRunId(runId: unknown): string {
  return read(() => fromWireArguments(OpCatalogService.method.getOpRun, [runId])).runId;
}

/** What backup_now reads and starts in the coordinator (coordinator.ts wires it to the native backup runner). */
export interface BackupNowHost {
  /** At the moment of the decision: maintenance mode, a bound backup bucket, automatic backups switched on, a backup
   * running or waiting for its lease (any trigger), and the runner's stop after a structural failure. */
  facts(): { maintenance: boolean; configured: boolean; enabled: boolean; active: boolean; manualRequired: boolean };
  /** When the last complete backup finished (epoch ms), or null; may read D1. */
  lastComplete(): Promise<number | null>;
  /** Starts this run's snapshot; called inside the ledger's transaction, once every check passed. */
  start(runId: string): void;
  /** This run's snapshot while it is the runner's current one: queued (waiting for its lease) or running; else null. */
  progress(runId: string): 'queued' | 'running' | null;
}
export type BackupNowFacts = ReturnType<BackupNowHost['facts']>;
/** How a backup_now snapshot ended, as the runner reports it. */
export interface BackupNowEnd { succeeded: boolean; error: string | null; files: number | null; bytes: number | null }

/** Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs that
 * were not refused; `lastComplete` is null when no complete backup is known (or it was not read). */
export function backupNowRefusal(input: Pick<RunOpInput, 'target' | 'until'>, facts: BackupNowFacts, startedToday: number,
  lastComplete: number | null, now: number): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (facts.maintenance) return 'maintenance';
  if (!facts.configured) return 'backup_unconfigured';
  if (!facts.enabled) return 'backup_disabled';
  if (facts.manualRequired) return 'manual_required';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (facts.active) return 'busy';
  if (lastComplete !== null && now - lastComplete < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** What retry_failed_deliveries reads in the coordinator, without D1: maintenance mode, the deployment's hold on sending
 * (FORCE_SEND_PAUSED), pause_sending's hold, and a snapshot holding the write lease. */
export interface RetryFacts { maintenance: boolean; forceSendPaused: boolean; opPaused: boolean; backupActive: boolean }
/** What it reads in D1 before it starts (ops-retry.ts retryTarget, one statement): the owner's pause, the default target
 * and its holds, and whether any failed delivery qualifies. */
export interface RetryTarget { sendPaused: boolean; forwarding: boolean; endpointPaused: boolean; endpointBlocked: boolean; eligible: boolean }
/** What retry_failed_deliveries reads and writes (coordinator.ts wires it to ops-retry.ts and the job table). */
export interface RetryHost {
  facts(): RetryFacts;
  /** One D1 read at the time `now`. */
  target(now: number): Promise<RetryTarget>;
  /** Sets up to MAX_RETRIES_PER_RUN qualifying deliveries pending in one D1 statement; answers their event IDs. */
  retry(now: number): Promise<string[]>;
  /** Schedules each event's delivery job (coordinator SQLite); called inside the ledger's transaction. */
  enqueue(eventIDs: readonly string[]): void;
}

/** Pure: why retry_failed_deliveries may not start now (a refusal code), or null. `startedToday` counts this UTC day's
 * runs that were not refused, `busy` is another run of it writing now; `target` is null when D1 was not read yet. */
export function retryRefusal(input: Pick<RunOpInput, 'target' | 'until'>, facts: RetryFacts, startedToday: number, busy: boolean,
  target: RetryTarget | null): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (facts.maintenance) return 'maintenance';
  if (facts.forceSendPaused) return 'force_send_paused';
  if (facts.opPaused) return 'op_paused';
  if (startedToday >= OPERATION_TABLE.retry_failed_deliveries.perUtcDay) return 'daily_cap';
  if (facts.backupActive) return 'backup_active';
  if (busy) return 'busy';
  if (!target) return null;
  if (target.sendPaused) return 'send_paused';
  if (!target.forwarding) return 'forwarding_off';
  if (target.endpointPaused) return 'endpoint_paused';
  if (target.endpointBlocked) return 'endpoint_blocked';
  if (!target.eligible) return 'nothing_to_retry';
  return null;
}

/** Pure: why a pause_sending run may not start now (a refusal code), or null. An until at or before `now` ends the hold. */
export function pauseRefusal(input: Pick<RunOpInput, 'target' | 'until'>, maintenance: boolean, now: number): string | null {
  if (input.target !== undefined || input.until === undefined) return 'invalid_argument';
  if (Date.parse(input.until) > now + OPERATION_TABLE.pause_sending.untilMaxHours * HOUR) return 'until_too_far';
  if (maintenance) return 'maintenance';
  return null;
}
/** pause_sending's hold while it is in force: the run that set it, its end and when the hold began (a run that
 * replaces a hold in force keeps its beginning). */
export interface SendPause { runId: string; until: number; since: number }
/** What pause_sending reads and tells the coordinator (coordinator.ts). */
export interface PauseHost {
  maintenance(): boolean;
  /** A hold ended before its until (an end run): held deliveries are due again; called inside the ledger's transaction. */
  ended(): void;
}

/** The hosts of the operations, by operation. */
export interface OpHosts { backupNow: BackupNowHost; retryFailed: RetryHost; pauseSending: PauseHost }
/** What runOp read before its transaction: backup_now's last complete backup, or retry_failed_deliveries' target. */
interface Reads { lastComplete?: number | null; target?: RetryTarget }

interface Storage { readonly sql: DurableObjectStorage['sql']; transactionSync<T>(closure: () => T): T }
type Row = {
  run_id: string; input: string; op: string; started_at: number;
  outcome: string | null; code: string | null; finished_at: number | null; counters: string | null;
};
const COLUMNS = 'run_id,input,op,started_at,outcome,code,finished_at,counters';
const STARTED = "(outcome IS NULL OR outcome<>'refused')";
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const iso = (time: number) => new Date(time).toISOString();
/** The input's identity: its wire JSON as the codec writes it. */
const inputKey = (request: RunOpInput) => JSON.stringify(toWire(RunOpInputSchema, request));
function answer(fields: { runId: string; op: string; state: string; code?: string | null; startedAt: number; finishedAt?: number | null;
  effectUntil?: number | null; counters?: Record<string, number> }): catalog.OpRun {
  return toWire(OpRunSchema, create(OpRunSchema, { runId: fields.runId, op: fields.op, state: fields.state, code: fields.code ?? undefined,
    startedAt: iso(fields.startedAt), finishedAt: fields.finishedAt == null ? undefined : iso(fields.finishedAt),
    effectUntil: fields.effectUntil == null ? undefined : iso(fields.effectUntil), counters: fields.counters ?? {} }));
}
/** A pause_sending run's end of its hold: its until when that is after the run started, null for an end run. A later run
 * that replaced or ended the hold leaves this as the run set it: the hold in force is the latest run's. */
function effectOf(row: Row): number | null {
  if (row.op !== 'pause_sending' || row.outcome !== 'succeeded') return null;
  const until = (JSON.parse(row.input) as { until?: string | null }).until;
  const time = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(time) && time > row.started_at ? time : null;
}

/** The run ledger in the coordinator's SQLite. A run's row is written when it is accepted or refused and once more when
 * it ends; while it runs, its state is its host's (`BackupNowHost.progress`, or this object's own pass). */
export class OpRunStore {
  private readonly storage: Storage;
  private readonly hosts: OpHosts;
  /** The retry_failed_deliveries run whose pass is writing D1 now (in memory: a restarted object has none). */
  private retrying: string | null = null;
  constructor(storage: Storage, hosts: OpHosts) {
    this.storage = storage; this.hosts = hosts;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS ops_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,day TEXT NOT NULL,
      started_at INTEGER NOT NULL,outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS ops_runs_day ON ops_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS ops_runs_started ON ops_runs(started_at)');
    // pause_sending's hold: at most one row, kept until the coordinator's alarm sees its until pass (expirePause).
    storage.sql.exec('CREATE TABLE IF NOT EXISTS ops_pause(op TEXT PRIMARY KEY,run_id TEXT NOT NULL,until INTEGER NOT NULL,since INTEGER NOT NULL) WITHOUT ROWID');
  }
  /** pause_sending's stored hold, in force or not yet cleared after its until. */
  private storedPause(): SendPause | null {
    const row = this.storage.sql.exec<{ run_id: string; until: number; since: number }>("SELECT run_id,until,since FROM ops_pause WHERE op='pause_sending'").toArray()[0];
    return row ? { runId: row.run_id, until: row.until, since: row.since } : null;
  }
  /** pause_sending's hold in force at `now`, or null: sending waits while it is (with FORCE_SEND_PAUSED and the owner's). */
  pause(now: number): SendPause | null {
    const pause = this.storedPause();
    return pause && pause.until > now ? pause : null;
  }
  /** When the stored hold ends (it may have passed already): the coordinator's alarm is due then. */
  pauseEnd(): number | null { return this.storedPause()?.until ?? null; }
  /** Clears a hold whose until has passed; true when it did (held deliveries are then due again). */
  expirePause(now: number): boolean {
    const pause = this.storedPause();
    if (!pause || pause.until > now) return false;
    this.storage.sql.exec("DELETE FROM ops_pause WHERE op='pause_sending'");
    return true;
  }
  /** A pause_sending run applied in its transaction: holds sending until `until`, or ends the hold (until at or before
   * now); answers the run's counters. */
  private applyPause(runId: string, until: number, now: number): Record<string, number> {
    const current = this.pause(now);
    if (until > now) {
      this.storage.sql.exec("INSERT OR REPLACE INTO ops_pause(op,run_id,until,since) VALUES('pause_sending',?,?,?)", runId, until, current?.since ?? now);
      return {};
    }
    this.storage.sql.exec("DELETE FROM ops_pause WHERE op='pause_sending'");
    if (current) this.hosts.pauseSending.ended();
    return { ended: current ? 1 : 0 };
  }
  /** Whether a retry_failed_deliveries pass is writing D1: a snapshot waits for it before its cut (coordinator.ts). */
  writing(): boolean { return this.retrying !== null; }
  private row(runId: string): Row | null {
    return this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM ops_runs WHERE run_id=?`, runId).toArray()[0] ?? null;
  }
  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): catalog.OpRun | null {
    const row = this.row(request.runId);
    if (!row) return null;
    if (row.input === key) return this.view(row, now);
    return answer({ runId: request.runId, op: request.op, state: 'refused', code: 'run_id_reused', startedAt: now, finishedAt: now });
  }
  /** Why the run may not start; the rules that need `reads` are checked only once they are there. */
  private refusal(request: RunOpInput, reads: Reads, now: number): string | null {
    if (!OPERATIONS.includes(request.op)) return 'unknown_op';
    const started = this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM ops_runs WHERE op=? AND day=? AND ${STARTED}`,
      request.op, day(now)).one().n;
    if (request.op === 'retry_failed_deliveries') {
      return retryRefusal(request, this.hosts.retryFailed.facts(), started, this.retrying !== null, reads.target ?? null);
    }
    if (request.op === 'pause_sending') return pauseRefusal(request, this.hosts.pauseSending.maintenance(), now);
    return backupNowRefusal(request, this.hosts.backupNow.facts(), started, reads.lastComplete ?? null, now);
  }
  /** runOp: the recorded run of this run_id, or a new run that is refused or started (a retry_failed_deliveries run
   * also ended). Throws invalid_input, or unavailable when the ledger holds as many runs of the new one's kind (started
   * or refused) as it may or the one D1 read failed. */
  async run(input: unknown, now: number): Promise<catalog.OpRun> {
    const request = parseRunOpInput(input), key = inputKey(request);
    const known = this.known(request, key, now);
    if (known) return known;
    // The one read that may leave the object, made only for a run that every other rule lets start.
    const reads: Reads = {};
    if (this.refusal(request, reads, now) === null) {
      if (request.op === 'retry_failed_deliveries') reads.target = await this.hosts.retryFailed.target(now);
      else if (request.op === 'backup_now') reads.lastComplete = await this.hosts.backupNow.lastComplete();
    }
    const answered = this.storage.transactionSync(() => {
      // Another call may have recorded this run_id while the read yielded.
      const again = this.known(request, key, now);
      if (again) return again;
      const code = this.refusal(request, reads, now);
      this.storage.sql.exec("DELETE FROM ops_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec('DELETE FROM ops_runs WHERE finished_at IS NOT NULL AND started_at<?', now - RUN_RETENTION_MS);
      const held = this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM ops_runs WHERE ${code ? "outcome='refused'" : STARTED}`).one().n;
      if (held >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      this.storage.sql.exec('INSERT INTO ops_runs(run_id,input,op,day,started_at,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?)',
        request.runId, key, request.op, day(now), now, code ? 'refused' : null, code, code ? now : null);
      // A pause run ends here, with the hold it set or ended.
      if (!code && request.op === 'pause_sending') {
        this.finish(request.runId, 'succeeded', null, this.applyPause(request.runId, Date.parse(request.until!), now), now);
        return this.view(this.row(request.runId)!, now);
      }
      // null: a retry pass starts once the row is committed.
      if (!code && request.op === 'retry_failed_deliveries') return null;
      if (!code) this.hosts.backupNow.start(request.runId);
      return this.view(this.row(request.runId)!, now);
    });
    if (answered) return answered;
    // Nothing awaits between the commit and here: no other call, nor a snapshot's cut, comes in before the flag is set.
    this.retrying = request.runId;
    return this.retryPass(request.runId, now);
  }
  /** retry_failed_deliveries' one D1 statement, then its jobs and its end in one transaction. A failed statement may
   * still have committed: an event it set pending without a job is due, and the next repair pass schedules it. */
  private async retryPass(runId: string, now: number): Promise<catalog.OpRun> {
    try {
      let retried: string[];
      try { retried = await this.hosts.retryFailed.retry(now); }
      catch {
        this.finish(runId, 'failed', 'retry_unavailable', null, now);
        return this.view(this.row(runId)!, now);
      }
      this.storage.transactionSync(() => {
        this.hosts.retryFailed.enqueue(retried);
        this.finish(runId, 'succeeded', null, { retried: retried.length }, now);
      });
      return this.view(this.row(runId)!, now);
    } finally { this.retrying = null; }
  }
  private finish(runId: string, outcome: 'succeeded' | 'failed', code: string | null, counters: Record<string, number> | null, now: number): void {
    this.storage.sql.exec('UPDATE ops_runs SET outcome=?,code=?,finished_at=?,counters=? WHERE run_id=? AND outcome IS NULL',
      outcome, code, now, counters ? JSON.stringify(counters) : null, runId);
  }
  /** getOpRun: the run's current state, or null when this app has none (never started, or pruned). */
  read(runId: string, now: number): catalog.OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row, now) : null;
  }
  /** The runner's report of a backup_now snapshot's end; only the first report of a run is recorded. */
  finishBackupNow(runId: string, end: BackupNowEnd, now: number): void {
    const counters = end.succeeded && end.files !== null && end.bytes !== null ? { files: end.files, bytes: end.bytes } : null;
    const code = end.succeeded ? null : isCatalogCode(end.error) ? end.error : 'backup_failed';
    this.finish(runId, end.succeeded ? 'succeeded' : 'failed', code, counters, now);
  }
  private view(row: Row, now: number): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome !== null) {
      return answer({ ...base, state: row.outcome, code: row.code, finishedAt: row.finished_at, effectUntil: effectOf(row),
        counters: row.counters ? JSON.parse(row.counters) : {} });
    }
    const progress = row.op === 'backup_now' ? this.hosts.backupNow.progress(row.run_id)
      : this.retrying === row.run_id ? 'running' : null;
    if (progress) return answer({ ...base, state: progress });
    // Unexpected: the runner moved on without reporting this run's end (its report is saved with its final phase), or
    // the object restarted during a retry pass (whose statement may or may not have committed). Recorded as failed, so
    // the run never reads as running forever.
    this.storage.sql.exec("UPDATE ops_runs SET outcome='failed',code='run_lost',finished_at=? WHERE run_id=? AND outcome IS NULL", now, row.run_id);
    return answer({ ...base, state: 'failed', code: 'run_lost', finishedAt: now });
  }
}

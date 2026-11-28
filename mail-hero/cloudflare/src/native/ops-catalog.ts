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
 * Mail Hero offers one operation, `backup_now` (no target, no until): one native snapshot now, the daily backup's run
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
 * `files` and `bytes` of the verified snapshot) or `failed` (the runner's error code). */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { formatMatches, fromWireArguments, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { opsError } from './ops-guard.ts';

const DAY = 86_400_000;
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
/** The operations Mail Hero runs; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** A finished run is kept this long after it started; within it a repeated run_id answers the recorded run. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/** Safety bounds on the ledger within those windows, far above Home's use (backup_now starts at most once a day): one
 * for started runs and one for refused runs, so a burst of refusals never blocks a run that may start. */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;
/** backup_now is refused with `recent_backup` when a complete backup finished less than this long ago. */
export const RECENT_BACKUP_MS = 20 * 3_600_000;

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
  counters?: Record<string, number> }): catalog.OpRun {
  return toWire(OpRunSchema, create(OpRunSchema, { runId: fields.runId, op: fields.op, state: fields.state, code: fields.code ?? undefined,
    startedAt: iso(fields.startedAt), finishedAt: fields.finishedAt == null ? undefined : iso(fields.finishedAt), counters: fields.counters ?? {} }));
}

/** The run ledger in the coordinator's SQLite. A run's row is written when it is accepted or refused and once more when
 * it ends; while it runs, its state is the runner's (`BackupNowHost.progress`). */
export class OpRunStore {
  private readonly storage: Storage;
  private readonly backupNow: BackupNowHost;
  constructor(storage: Storage, backupNow: BackupNowHost) {
    this.storage = storage; this.backupNow = backupNow;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS ops_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,day TEXT NOT NULL,
      started_at INTEGER NOT NULL,outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS ops_runs_day ON ops_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS ops_runs_started ON ops_runs(started_at)');
  }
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
  private refusal(request: RunOpInput, lastComplete: number | null, now: number): string | null {
    if (!OPERATIONS.includes(request.op)) return 'unknown_op';
    const started = this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM ops_runs WHERE op=? AND day=? AND ${STARTED}`,
      request.op, day(now)).one().n;
    return backupNowRefusal(request, this.backupNow.facts(), started, lastComplete, now);
  }
  /** runOp: the recorded run of this run_id, or a new run that is refused or started. Throws invalid_input, or
   * unavailable when the ledger holds as many runs of the new one's kind (started or refused) as it may. */
  async run(input: unknown, now: number): Promise<catalog.OpRun> {
    const request = parseRunOpInput(input), key = inputKey(request);
    const known = this.known(request, key, now);
    if (known) return known;
    // The one read that may leave the object, made only for a run that every other rule lets start.
    const lastComplete = this.refusal(request, null, now) === null ? await this.backupNow.lastComplete() : null;
    return this.storage.transactionSync(() => {
      // Another call may have recorded this run_id while the read yielded.
      const again = this.known(request, key, now);
      if (again) return again;
      const code = this.refusal(request, lastComplete, now);
      this.storage.sql.exec("DELETE FROM ops_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec('DELETE FROM ops_runs WHERE finished_at IS NOT NULL AND started_at<?', now - RUN_RETENTION_MS);
      const held = this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM ops_runs WHERE ${code ? "outcome='refused'" : STARTED}`).one().n;
      if (held >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      this.storage.sql.exec('INSERT INTO ops_runs(run_id,input,op,day,started_at,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?)',
        request.runId, key, request.op, day(now), now, code ? 'refused' : null, code, code ? now : null);
      if (!code) this.backupNow.start(request.runId);
      return this.view(this.row(request.runId)!, now);
    });
  }
  /** getOpRun: the run's current state, or null when this app has none (never started, or pruned). */
  read(runId: string, now: number): catalog.OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row, now) : null;
  }
  /** The runner's report of a backup_now snapshot's end; only the first report of a run is recorded. */
  finishBackupNow(runId: string, end: BackupNowEnd, now: number): void {
    const counters = end.succeeded && end.files !== null && end.bytes !== null ? JSON.stringify({ files: end.files, bytes: end.bytes }) : null;
    const code = end.succeeded ? null : isCatalogCode(end.error) ? end.error : 'backup_failed';
    this.storage.sql.exec('UPDATE ops_runs SET outcome=?,code=?,finished_at=?,counters=? WHERE run_id=? AND outcome IS NULL',
      end.succeeded ? 'succeeded' : 'failed', code, now, counters, runId);
  }
  private view(row: Row, now: number): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome !== null) {
      return answer({ ...base, state: row.outcome, code: row.code, finishedAt: row.finished_at, counters: row.counters ? JSON.parse(row.counters) : {} });
    }
    const progress = row.op === 'backup_now' ? this.backupNow.progress(row.run_id) : null;
    if (progress) return answer({ ...base, state: progress });
    // Unexpected: the runner moved on without reporting this run's end (its report is saved with its final phase).
    // Recorded as failed, so the run never reads as running forever.
    this.storage.sql.exec("UPDATE ops_runs SET outcome='failed',code='run_lost',finished_at=? WHERE run_id=? AND outcome IS NULL", now, row.run_id);
    return answer({ ...base, state: 'failed', code: 'run_lost', finishedAt: now });
  }
}

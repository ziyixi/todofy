/**
 * ops.catalog.v1 for Personal MCP (proto/ops/catalog/v1/op_catalog.proto): the run ledger of the operations Home starts
 * and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`, copied from Mail Hero's
 * (mail-hero/cloudflare/src/native/ops-catalog.ts) and Storage's (storage/worker/src/op-runs.ts) because apps never
 * import each other. Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only. The ledger is SubscriptionStore SQLite
 * (`op_runs`), which the daily backup holds like every table (backup.ts; a refused run is no data there). A run is
 * idempotent per run_id while it is kept (a started run 30 days, a refused one a day): the same input answers the same
 * run (a refused one too), another input is refused with `run_id_reused`. While a restore is unfinished the store
 * answers no run (store.ts): `unavailable`, with the ledger left as the restore fills it.
 *
 * Personal MCP offers two operations. `backup_verify` (no target, no until; backup-verify.ts) reads the newest complete
 * backup back from the bucket and checks every part against its manifest; it is refused (never started) with
 * `invalid_argument`, `backup_unconfigured`, `backup_missing` (no complete backup yet), `daily_cap` and `busy` (a backup
 * job or a verification runs), and ends `succeeded` (counters `parts`, `rows`, `bytes`, `failed_parts`) or `failed`
 * with the first problem found. `backup_now` (no target, no until) is the daily backup's job (backup.ts) started at
 * once and marked manual. Nothing pauses while it runs: tool calls, subscriptions and deliveries go on, each step holds
 * the object only for its synchronous read, and a scheduled job that falls due waits for it to end. A manual backup
 * never takes one of the scheduled backups' places: only the newest manual backup is kept beside them; nor does it move
 * their daily schedule. It is refused (never started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `backup_unconfigured` without the BACKUPS bucket, the deployment's only backup switch;
 * - `store_empty` when the store holds no rows (a new object waiting for its restore), which no job backs up;
 * - `daily_cap` when a backup_now run already started this UTC day, a failed one included;
 * - `busy` while another job, scheduled or manual, runs, or a verification runs (a manual backup's cleanup could delete
 *   the manual backup it checks);
 * - `recent_backup` when a complete backup finished less than RECENT_BACKUP_MS ago.
 * An accepted run reads `queued` until the job's first step plans the tables, `running` until it ends, then `succeeded`
 * (counters `rows`, `parts` and `bytes` of its backup) or `failed` (`storage_error`), recorded in the step that stores
 * the job's end.
 */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { formatMatches, fromWireArguments, toWire, WireJsonError } from '@ziyixi/proto/wire-json';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What this code holds of an operation, as personal-mcp/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/ops.test.ts compares the two): its tier and undo kind, its target kind and the longest until it
 * takes (null: it refuses one), its own runs per UTC day and who may ask (null: anyone). */
export interface OperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly target: string | null;
  readonly untilMaxHours: number | null;
  readonly perUtcDay: number | null;
  readonly via: readonly catalog.RunOpInput['via'][] | null;
}
/** The operations SubscriptionStore runs; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  backup_verify: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** A started run is kept this long after it started, its end settled first (a run whose job is gone reads run_lost);
 * within it a repeated run_id answers the recorded run. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/** Safety bounds on the ledger within those windows, far above Home's use (backup_now starts at most once a day): one
 * for started runs and one for refused runs, so a burst of refusals never blocks a run that may start. */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;
/**
 * backup_now is refused with `recent_backup` when a complete backup finished less than this long ago: Mail Hero's
 * window, so every app's backup_now reads the same. It is shorter than the 24 hours between two daily backups, so a day
 * whose scheduled backup failed or did not run can always have one, and it spares a copy of a backup made earlier the
 * same day.
 */
export const RECENT_BACKUP_MS = 20 * HOUR;

/** What an ops-v1 method rejects with: the message crosses RPC intact (contracts/ops-v1). */
export function opsError(code: 'invalid_input' | 'unavailable'): never {
  throw new Error(code);
}

/** Whether `value` is an ops.catalog.v1 `Code`. */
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

/** What backup_now reads, at the moment of the decision (backup.ts `manualFacts`). */
export interface BackupNowFacts {
  readonly configured: boolean;
  readonly empty: boolean;
  readonly active: boolean;
  readonly lastComplete: number | null;
}
/** Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs of it
 * that were not refused. */
export function backupNowRefusal(input: Pick<RunOpInput, 'target' | 'until'>, facts: BackupNowFacts, startedToday: number,
  now: number): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (!facts.configured) return 'backup_unconfigured';
  if (facts.empty) return 'store_empty';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (facts.active) return 'busy';
  if (facts.lastComplete !== null && now - facts.lastComplete < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** What backup_verify reads, at the moment of the decision (backup-verify.ts `verifyFacts`). */
export interface VerifyFacts {
  readonly configured: boolean;
  /** The last complete backup, or null before one. */
  readonly backup: object | null;
  /** A backup job or a verification runs. */
  readonly active: boolean;
}
/** Pure: why backup_verify may not start now (a refusal code), or null. */
export function verifyRefusal(input: Pick<RunOpInput, 'target' | 'until'>, facts: VerifyFacts, startedToday: number): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (!facts.configured) return 'backup_unconfigured';
  if (facts.backup === null) return 'backup_missing';
  if (startedToday >= OPERATION_TABLE.backup_verify.perUtcDay) return 'daily_cap';
  if (facts.active) return 'busy';
  return null;
}

/** The store's side of an operation (store.ts, over backup.ts and backup-verify.ts). */
interface OperationHost<Facts> {
  facts(): Facts;
  /** Starts the run's job, inside the ledger's transaction once every check passed. */
  start(runId: string, now: number): void;
  /** The run's job while it is the current one; null once it is not. */
  progress(runId: string): 'queued' | 'running' | null;
}
export type BackupNowHost = OperationHost<BackupNowFacts>;
export type VerifyHost = OperationHost<VerifyFacts>;
/** How a run's job ended (backup.ts `ManualEnd`, backup-verify.ts `VerifyEnd`). */
export interface RunEnd {
  readonly runId: string;
  readonly succeeded: boolean;
  readonly code: string | null;
  /** The run's counters; a failed backup_now reports none, a failed verification what it checked. */
  readonly counters: Record<string, number>;
  /** Whether a failed run keeps its counters (a verification's). */
  readonly countsOnFailure?: boolean;
}

interface Storage { readonly sql: SqlStorage; transactionSync<T>(closure: () => T): T }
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

/**
 * The run ledger in SubscriptionStore's SQLite. A run's row is written when it is accepted or refused, and once more when
 * its job ends. The table keeps its rowid: the backup reads every table by rowid.
 */
export class OpRunStore {
  private readonly storage: Storage;
  private readonly backupNow: BackupNowHost;
  private readonly verify: VerifyHost | null;
  /** Without `verify` (a test of backup_now's ledger alone), backup_verify is refused `unknown_op`. */
  constructor(storage: Storage, backupNow: BackupNowHost, verify: VerifyHost | null = null) {
    this.storage = storage; this.backupNow = backupNow; this.verify = verify;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS op_runs (
      run_id TEXT PRIMARY KEY, input TEXT NOT NULL, op TEXT NOT NULL, day TEXT NOT NULL, started_at INTEGER NOT NULL,
      outcome TEXT, code TEXT, finished_at INTEGER, counters TEXT
    )`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
  }
  private row(runId: string): Row | null {
    return this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE run_id=?`, runId).toArray()[0] ?? null;
  }
  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): catalog.OpRun | null {
    const row = this.row(request.runId);
    if (!row) return null;
    if (row.input === key) return this.view(row, now);
    return answer({ runId: request.runId, op: request.op, state: 'refused', code: 'run_id_reused', startedAt: now, finishedAt: now });
  }
  /** runOp: the recorded run of this run_id, or a new run that is refused or started. Throws invalid_input, or
   * unavailable when the ledger holds as many runs of the new one's kind (started or refused) as it may. */
  run(input: unknown, now: number): catalog.OpRun {
    const request = parseRunOpInput(input), key = inputKey(request);
    return this.storage.transactionSync(() => {
      const known = this.known(request, key, now);
      if (known) return known;
      const started = this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM op_runs WHERE op=? AND day=? AND ${STARTED}`,
        request.op, day(now)).one().n;
      const code = this.refusal(request, started, now);
      this.storage.sql.exec("DELETE FROM op_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      // An old run without an end is settled as it is read: the current job's run stays, a lost one (a manual backup's
      // own run after a restore of it, which nothing may read again) is recorded failed and goes with the others.
      for (const row of this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL AND started_at<?`,
        now - RUN_RETENTION_MS).toArray()) this.view(row, now);
      this.storage.sql.exec('DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at<?', now - RUN_RETENTION_MS);
      const held = this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM op_runs WHERE ${code ? "outcome='refused'" : STARTED}`).one().n;
      if (held >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      this.storage.sql.exec('INSERT INTO op_runs(run_id,input,op,day,started_at,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?)',
        request.runId, key, request.op, day(now), now, code ? 'refused' : null, code, code ? now : null);
      if (!code) (request.op === 'backup_verify' ? this.verify : this.backupNow)?.start(request.runId, now);
      const row = this.row(request.runId);
      if (row === null) return opsError('unavailable');
      return this.view(row, now);
    });
  }
  /** getOpRun: the run's current state, or null when this store has none (never started, or pruned). */
  read(runId: string, now: number): catalog.OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row, now) : null;
  }
  /** Why `request` may not start now, or null: `unknown_op` for an operation this store does not run. */
  private refusal(request: RunOpInput, started: number, now: number): string | null {
    if (request.op === 'backup_now') return backupNowRefusal(request, this.backupNow.facts(), started, now);
    if (request.op === 'backup_verify' && this.verify) return verifyRefusal(request, this.verify.facts(), started);
    return 'unknown_op';
  }
  /** A job's report of its run's end, in the transaction that stores it; only the first one is recorded. */
  finishRun(end: RunEnd, now: number): void {
    const code = end.succeeded ? null : isCatalogCode(end.code) ? end.code : 'backup_failed';
    this.storage.sql.exec('UPDATE op_runs SET outcome=?,code=?,finished_at=?,counters=? WHERE run_id=? AND outcome IS NULL',
      end.succeeded ? 'succeeded' : 'failed', code, now, JSON.stringify(end.succeeded || end.countsOnFailure ? end.counters : {}),
      end.runId);
  }
  private view(row: Row, now: number): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome !== null) {
      return answer({ ...base, state: row.outcome, code: row.code, finishedAt: row.finished_at,
        counters: row.counters ? JSON.parse(row.counters) as Record<string, number> : {} });
    }
    const host = row.op === 'backup_now' ? this.backupNow : row.op === 'backup_verify' ? this.verify : null;
    const progress = host?.progress(row.run_id) ?? null;
    if (progress) return answer({ ...base, state: progress });
    // The job is gone without its end recorded: a restore of the backup this run was making (whose own ledger read it
    // as running), or a bug. Recorded as failed, so the run never reads as running forever.
    this.storage.sql.exec("UPDATE op_runs SET outcome='failed',code='run_lost',finished_at=? WHERE run_id=? AND outcome IS NULL", now, row.run_id);
    return answer({ ...base, state: 'failed', code: 'run_lost', finishedAt: now });
  }
}

/**
 * ops.catalog.v1 for the links app (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on
 * the `Ops` entrypoint (ops.ts) next to ops-v1, capability `op_catalog`. The ledger follows Mail Hero's
 * (mail-hero/cloudflare/src/native/ops-catalog.ts) and Storage's (storage/worker/src/op-runs.ts), copied because apps
 * never import each other. Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only. The run ledger is the LinksBackup object's
 * SQLite (`op_runs`, backup-alarm.ts): not D1, so never in a backup, and a restore into a new database keeps it. A run
 * is idempotent per run_id while it is kept (a started run 30 days, a refused one a day): the same input answers the
 * same run (a refused one too), another input is refused with `run_id_reused`.
 *
 * The one operation, `backup_now` (no target, no until), runs the daily backup's job now, marked manual
 * (backup-runner.ts): the same bounded steps, STEP_MS apart. Redirects and owner edits go on meanwhile, so nothing
 * pauses; as in the daily job, an edit made while it runs may or may not be in the copy. A manual backup never takes
 * one of the KEEP places of the scheduled ones (only the newest manual backup is kept beside them), and it leaves the
 * daily slot and the scheduled job's retries where they were. The app has no maintenance mode and no switch that keeps
 * automatic backups off: the bucket's binding is the only one. It is refused (never started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `backup_unconfigured` without the backup bucket;
 * - `daily_cap` when a backup_now run already started this UTC day (a failed one too);
 * - `busy` while a backup job runs or is due now (a scheduled one, a queued backup_now run, or no state yet: the next
 *   Alarm starts a job at once);
 * - `recent_backup` when a complete backup finished less than RECENT_BACKUP_MS ago.
 * An accepted run is `queued` until the Alarm starts its job, `running` until the job ends, then `succeeded` (counters
 * `rows` and `bytes` of the backup) or `failed` (the job's error code).
 */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { ErrorCode, ErrorCodeSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { formatMatches, fromWireArguments, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';
import type { BackupRun, ManualEnd } from './backup-runner.ts';

const DAY = 86_400_000;

/**
 * What this code holds of an operation, as links/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/ops-catalog.test.ts compares the two): its tier and undo kind, its target kind and the longest
 * until it takes (null: it refuses one), its own runs per UTC day and who may ask (null: anyone).
 */
export interface OperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly target: string | null;
  readonly untilMaxHours: number | null;
  readonly perUtcDay: number | null;
  readonly via: readonly catalog.RunOpInput['via'][] | null;
}
/** The operations the links app runs; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** A finished run is kept this long after it started; within it a repeated run_id answers the recorded run. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/**
 * Safety bounds on the ledger within those windows, far above Home's use (backup_now starts at most once a day): one
 * for started runs and one for refused runs, so a burst of refusals never blocks a run that may start.
 */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;
/**
 * backup_now is refused with `recent_backup` when a complete backup finished less than this long ago: shorter than the
 * day between two scheduled jobs, so a day whose scheduled job failed or never ran can always be backed up by hand.
 */
export const RECENT_BACKUP_MS = 20 * 3_600_000;

const ERROR_CODES: readonly string[] = wireEnum(ErrorCodeSchema, ErrorCode).names;
/** ops.catalog.v1 rejects with ops-v1's codes, and getOpRun with `not_found` for a run this app has none of. */
export const OP_CATALOG_ERROR_CODES: readonly string[] = [...ERROR_CODES, 'not_found'];

/** What an ops-v1 method rejects with: the message crosses RPC intact (contracts/ops-v1). */
export function opsError(code: 'invalid_input' | 'unavailable'): never {
  throw new Error(code);
}

/** Rejects only with one of `codes` (ops-v1's ErrorCodes by default); a bug or a storage error is `unavailable`. */
export async function opsCall<T>(operation: () => Promise<T>, codes: readonly string[] = ERROR_CODES): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new Error(error instanceof Error && codes.includes(error.message) ? error.message : 'unavailable');
  }
}

/** Whether `value` is an ops.catalog.v1 `Code`: a job's error code may be reported as it is. */
export function isCatalogCode(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_catalog_v1_op_catalog, 'Code', value);
}
function read<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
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

/** What backup_now decides by in state.json (backup-runner.ts `backupNowState`). */
export interface BackupNowState {
  /** A job runs, or one is due now: the daily slot came, or there is no state yet (the next Alarm starts one at once). */
  readonly busy: boolean;
  /** When the newest complete backup finished (epoch ms), or null before one. */
  readonly lastComplete: number | null;
}

/**
 * Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs that were
 * not refused, `open` says one of the ledger's runs is still queued or running; `backup` is null while state.json is not
 * read yet, and the rules that need it are then left out.
 */
export function backupNowRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  configured: boolean,
  startedToday: number,
  open: boolean,
  backup: BackupNowState | null,
  now: number,
): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (!configured) return 'backup_unconfigured';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (open || backup?.busy === true) return 'busy';
  const last = backup?.lastComplete ?? null;
  if (last !== null && now - last < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** What backup_now reads and starts in the LinksBackup object (backup-alarm.ts). */
export interface BackupNowHost {
  /** Whether the backup bucket is bound. */
  readonly configured: boolean;
  /** state.json's facts at the moment of the decision; rejects when the bucket does not answer. */
  state(): Promise<BackupNowState>;
  /**
   * Called once every check passed, before the run is recorded: arms the Alarm at once, whose run starts the job (it
   * reads the queued run from this ledger). A rejection records nothing.
   */
  start(): Promise<void>;
}

/** The Durable Object storage surface the ledger uses. */
interface Storage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}
// A type, not an interface: SqlStorage's rows are records.
type Row = {
  run_id: string;
  input: string;
  op: string;
  started_at: number;
  /** 1 once the run's backup job started (state.json named it), 0 while it is queued. */
  job: number;
  outcome: string | null;
  code: string | null;
  finished_at: number | null;
  counters: string | null;
};
const COLUMNS = 'run_id,input,op,started_at,job,outcome,code,finished_at,counters';
const STARTED = "(outcome IS NULL OR outcome<>'refused')";
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const iso = (time: number) => new Date(time).toISOString();
/** The input's identity: its wire JSON as the codec writes it. */
const inputKey = (request: RunOpInput) => JSON.stringify(toWire(RunOpInputSchema, request));
function answer(fields: {
  runId: string;
  op: string;
  state: string;
  code?: string | null;
  startedAt: number;
  finishedAt?: number | null;
  counters?: Record<string, number>;
}): catalog.OpRun {
  return toWire(
    OpRunSchema,
    create(OpRunSchema, {
      runId: fields.runId,
      op: fields.op,
      state: fields.state,
      ...(fields.code ? { code: fields.code } : {}),
      startedAt: iso(fields.startedAt),
      ...(fields.finishedAt == null ? {} : { finishedAt: iso(fields.finishedAt) }),
      counters: fields.counters ?? {},
    }),
  );
}

/**
 * The run ledger in LinksBackup's SQLite. A run's row is written when it is accepted or refused, again when its job
 * starts and once more when the job ends: the Alarm reports both (`settle`), from state.json, which keeps the end of the
 * last manual backup, so an end the Alarm could not record is recorded by the next one.
 */
export class OpRunStore {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS op_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,day TEXT NOT NULL,
      started_at INTEGER NOT NULL,job INTEGER NOT NULL DEFAULT 0,outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
  }
  private row(runId: string): Row | null {
    return this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE run_id=?`, runId).toArray()[0] ?? null;
  }
  private count(where: string, ...bindings: unknown[]): number {
    return this.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM op_runs WHERE ${where}`, ...bindings).one().n;
  }
  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): catalog.OpRun | null {
    const row = this.row(request.runId);
    if (!row) return null;
    if (row.input === key) return this.view(row);
    return answer({ runId: request.runId, op: request.op, state: 'refused', code: 'run_id_reused', startedAt: now, finishedAt: now });
  }
  private refusal(request: RunOpInput, configured: boolean, backup: BackupNowState | null, now: number): string | null {
    if (!OPERATIONS.includes(request.op)) return 'unknown_op';
    const started = this.count(`op=? AND day=? AND ${STARTED}`, request.op, day(now));
    return backupNowRefusal(request, configured, started, this.count('outcome IS NULL') > 0, backup, now);
  }
  /**
   * runOp: the recorded run of this run_id, or a new run that is refused or started. Throws invalid_input; unavailable
   * when the ledger holds as many runs of the new one's kind (started or refused) as it may; and the host's errors
   * (state.json not answering, the Alarm not armed), before anything is recorded.
   */
  async run(input: unknown, now: number, host: BackupNowHost): Promise<catalog.OpRun> {
    const request = parseRunOpInput(input);
    const key = inputKey(request);
    const known = this.known(request, key, now);
    if (known) return known;
    // The one read that leaves the object (state.json), made only for a run that every other rule lets start.
    const first = this.refusal(request, host.configured, null, now);
    const code = first ?? this.refusal(request, host.configured, await host.state(), now);
    if (code === null) await host.start();
    return this.storage.transactionSync(() => {
      // Another call may have recorded this run_id while the read yielded.
      const again = this.known(request, key, now);
      if (again) return again;
      this.storage.sql.exec("DELETE FROM op_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec('DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at<?', now - RUN_RETENTION_MS);
      if (this.count(code ? "outcome='refused'" : STARTED) >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      this.storage.sql.exec(
        'INSERT INTO op_runs(run_id,input,op,day,started_at,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?)',
        request.runId,
        key,
        request.op,
        day(now),
        now,
        code ? 'refused' : null,
        code,
        code ? now : null,
      );
      const row = this.row(request.runId);
      return row ? this.view(row) : opsError('unavailable');
    });
  }
  /** getOpRun: the run's current state, or null when this app has none (never started, or pruned). */
  read(runId: string): catalog.OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row) : null;
  }
  /** The queued backup_now run whose job the Alarm starts next, or null. */
  queued(): string | null {
    return (
      this.storage.sql.exec<{ run_id: string }>('SELECT run_id FROM op_runs WHERE outcome IS NULL AND job=0 ORDER BY started_at LIMIT 1').toArray()[0]
        ?.run_id ?? null
    );
  }
  /**
   * What one Alarm's backup run reported (backup-runner.ts): an open run whose job state.json names is running; one whose
   * end it keeps has ended; one whose job is gone without an end (state.json lost or replaced) failed with `run_lost`;
   * without the bucket, every open run failed with `backup_unconfigured`.
   */
  settle(report: Pick<BackupRun, 'step' | 'manual_job' | 'manual_end'>, now: number): void {
    const open = this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL`).toArray();
    for (const row of open) {
      const end: ManualEnd | undefined = report.manual_end?.run_id === row.run_id ? report.manual_end : undefined;
      if (end) this.finish(row.run_id, end);
      else if (report.manual_job === row.run_id) this.storage.sql.exec('UPDATE op_runs SET job=1 WHERE run_id=? AND job=0', row.run_id);
      else if (report.step === 'unbound') this.fail(row.run_id, 'backup_unconfigured', now);
      else if (row.job === 1) this.fail(row.run_id, 'run_lost', now);
    }
  }
  private finish(runId: string, end: ManualEnd): void {
    const succeeded = end.outcome === 'succeeded';
    const code = succeeded ? null : isCatalogCode(end.code) ? end.code : 'backup_failed';
    const counters = succeeded ? JSON.stringify({ rows: end.rows, bytes: end.bytes }) : null;
    this.storage.sql.exec(
      'UPDATE op_runs SET job=1,outcome=?,code=?,finished_at=?,counters=? WHERE run_id=? AND outcome IS NULL',
      end.outcome,
      code,
      end.finished_at,
      counters,
      runId,
    );
  }
  private fail(runId: string, code: string, now: number): void {
    this.storage.sql.exec("UPDATE op_runs SET outcome='failed',code=?,finished_at=? WHERE run_id=? AND outcome IS NULL", code, now, runId);
  }
  private view(row: Row): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome === null) return answer({ ...base, state: row.job ? 'running' : 'queued' });
    return answer({
      ...base,
      state: row.outcome,
      code: row.code,
      finishedAt: row.finished_at,
      counters: row.counters ? (JSON.parse(row.counters) as Record<string, number>) : {},
    });
  }
}

/**
 * ops.catalog.v1 for mailsort (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the run ledger of the
 * operations Home starts and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`, following Mail Hero's
 * (mail-hero/cloudflare/src/native/ops-catalog.ts) and Storage's (storage/worker/src/op-runs.ts) because apps never
 * import each other. Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only, never a subject, a sender, an address or a
 * label name. The ledger is MailsortState's SQLite table `op_runs` (store.ts), which the daily backup holds like every
 * table; it is no record of the owner's (backup.ts SELF_FILLED: a new object's refused runs never make it non-empty, and
 * a restore drops it with every table). A run is idempotent per run_id while it is kept (a started run
 * RUN_RETENTION_MS, a refused one REFUSED_RETENTION_MS): the same input answers the same run (a refused one too),
 * another input is refused with `run_id_reused`. While a restore is unfinished MailsortState answers no run (state.ts):
 * `unavailable`, with the ledger left as the restore fills it.
 *
 * Mailsort offers three operations here. `backup_now` (no target, no until): the daily backup's job (backup.ts) for this
 * run, marked manual, which the next Alarm step starts. While its job copies the store (a minute or so, at most
 * BACKUP_MAX_JOB_MS) the pipeline waits: no Gmail sync, no model request and no label write; the owner's edits go on,
 * exactly as during the daily job. A manual backup never takes one of the scheduled backups' places (only the newest
 * manual backup is kept beside them), nor moves their schedule or their failed jobs' retries. It is refused (never
 * started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `backup_unconfigured` without the BACKUPS bucket, the deployment's only backup switch;
 * - `store_empty` when the store holds none of the owner's records (a new object waiting for its setup or restore),
 *   which no job backs up;
 * - `daily_cap` when a backup_now run already started this UTC day, a failed one included;
 * - `busy` while a job runs, a manual one waits for its first step, or the scheduled one is due (it starts at the next
 *   Alarm anyway);
 * - `recent_backup` when a complete backup finished less than RECENT_BACKUP_MS ago.
 * An accepted run reads `queued` until the Alarm starts its job, `running` until the job ends, then `succeeded`
 * (counters `rows`, `parts` and `bytes` of its backup) or `failed` (the job's failure code), recorded in the transaction
 * that stores the job's end. A run whose job is gone without an end reads `failed`: `run_lost` (a restore of the backup
 * the run was making), or `backup_unconfigured` once the bucket's binding is gone, which drops a job still queued. A job
 * already copying when the binding goes stays: its run reads `running` and ends with that job once the binding is back.
 *
 * `mode_off` and `mode_live` (T2, no target, no until: undone by hand, the owner's settings or the other operation) set
 * the owner's mode (settings.ts), exactly as the owner's UpdateSettings of `mode` does; the mode in force stays the
 * lower of it and the deployment's MAILSORT_MODE ceiling (contracts/ops-v1 IMPLEMENTATION.md §1). `mode_off` stops the
 * pipeline (no Gmail read or write, no model request), from any caller. `mode_live` lets the pipeline write labels to
 * Gmail, an outside system, so only the owner starts it on Home: any other caller is refused with `owner_home_only`
 * (before any other refusal, as Storage refuses its cleanup), and it is refused with `mode_limited` while the ceiling is
 * below live, so it never asks for more than the deployment allows. Either reads `succeeded` at once with counter
 * `changed` (0 when the mode was already that one) and is refused with `invalid_argument` for a target or an until.
 */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { formatMatches, fromWireArguments, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { DAY, HOUR } from './limits.ts';
import type { Store } from './store.ts';

/** A mailsort mode (env.ts ModeName), named here so the ledger needs none of the pipeline's modules. */
type ModeName = 'off' | 'shadow' | 'live';

/**
 * What this code holds of an operation, as mailsort/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/op-runs.test.ts compares the two): its tier and undo kind, its target kind and the longest until it
 * takes (null: it refuses one), its own runs per UTC day and who may ask (null: anyone).
 */
export interface OperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly target: string | null;
  readonly untilMaxHours: number | null;
  readonly perUtcDay: number | null;
  readonly via: readonly catalog.RunOpInput['via'][] | null;
}
/** The operations MailsortState runs over ops.catalog.v1; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  mode_off: { tier: 'T2', undo: 'manual', target: null, untilMaxHours: null, perUtcDay: null, via: null },
  mode_live: { tier: 'T2', undo: 'manual', target: null, untilMaxHours: null, perUtcDay: null, via: ['owner_home'] },
} as const satisfies Readonly<Record<string, OperationFacts>>;
/** The owner's mode each mode operation sets. */
export const MODE_OPERATIONS: Readonly<Record<string, ModeName>> = { mode_off: 'off', mode_live: 'live' };

/**
 * Pure: why a mode operation may not start now (a refusal code), or null. `ceiling` is the deployment's MAILSORT_MODE.
 * The caller first: an operation that names its callers (mode_live: `owner_home` only) refuses any other.
 */
export function modeRefusal(input: Pick<RunOpInput, 'op' | 'target' | 'until' | 'via'>, ceiling: ModeName): string | null {
  const facts: OperationFacts | undefined = (OPERATION_TABLE as Readonly<Record<string, OperationFacts>>)[input.op];
  const allowed: readonly string[] | null = facts?.via ?? null;
  if (allowed !== null && !allowed.includes(input.via)) return 'owner_home_only';
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (MODE_OPERATIONS[input.op] === 'live' && ceiling !== 'live') return 'mode_limited';
  return null;
}
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** A started run is kept this long after it started, its end settled first; within it a repeated run_id answers it. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/**
 * Safety bounds on the ledger within those windows, far above Home's use (backup_now starts at most once a day): one for
 * started runs and one for refused runs, so a burst of refusals never blocks a run that may start.
 */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;
/**
 * backup_now is refused with `recent_backup` when a complete backup finished less than this long ago. Mailsort backs up
 * once a day (backup_stale after three days): the window is shorter than the 24 hours between two daily backups, so a
 * day whose scheduled backup failed or did not run can always have one, and it spares a second pause of the pipeline
 * for a copy of a backup made earlier the same day. Mail Hero's window, so every app's backup_now reads the same.
 */
export const RECENT_BACKUP_MS = 20 * HOUR;

/** Whether `value` is an ops.catalog.v1 `Code`. */
export function isCatalogCode(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_catalog_v1_op_catalog, 'Code', value);
}

/** Thrown for an input the contract refuses; ops.ts and state.ts answer it as `invalid_input`. */
export class InvalidInput extends Error {
  constructor() {
    super('invalid_input');
  }
}
function read<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof WireJsonError) throw new InvalidInput();
    throw error;
  }
}
/** runOp's input read strictly with the contract's rules; anything else throws InvalidInput. */
export function parseRunOpInput(input: unknown): RunOpInput {
  return read(() => fromWireArguments(OpCatalogService.method.runOp, [input]));
}
/** getOpRun's run id, read the same way. */
export function parseRunId(runId: unknown): string {
  return read(() => fromWireArguments(OpCatalogService.method.getOpRun, [runId])).runId;
}

/** What backup_now decides by, read at the moment of the decision (backup.ts `manualFacts`). */
export interface BackupNowFacts {
  /** The BACKUPS bucket is bound. */
  readonly configured: boolean;
  /** None of the owner's records (backup.ts storeEmpty). */
  readonly empty: boolean;
  /** A job runs, a manual one waits for its first step, or the scheduled one is due. */
  readonly active: boolean;
  /** When the last complete backup finished (ms), or null. */
  readonly lastComplete: number | null;
}
/**
 * Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs of it that
 * were not refused.
 */
export function backupNowRefusal(input: Pick<RunOpInput, 'target' | 'until'>, facts: BackupNowFacts, startedToday: number, now: number): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (!facts.configured) return 'backup_unconfigured';
  if (facts.empty) return 'store_empty';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (facts.active) return 'busy';
  if (facts.lastComplete !== null && now - facts.lastComplete < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** MailsortState's side of backup_now (state.ts, over backup.ts). */
export interface BackupNowHost {
  facts(now: number): BackupNowFacts;
  /** Queues the run's manual job, inside the ledger's transaction once every check passed. */
  start(runId: string, now: number): void;
  /** The run's job while it waits or runs; null once it is neither (a queued one is dropped without the bucket). */
  progress(runId: string): 'queued' | 'running' | null;
  /** Why a run without an end and without a job ended: `run_lost`, or `backup_unconfigured` without the bucket. */
  lost(): string;
  /** The deployment's MAILSORT_MODE ceiling (env.ts modeCeiling), for the mode operations. */
  ceiling(): ModeName;
  /** Sets the owner's mode as UpdateSettings does (settings.ts, a new etag), inside the ledger's transaction; whether it
   * changed (false when it was already `mode`). */
  setMode(mode: ModeName, now: number): boolean;
}
/** How a backup_now job ended (backup.ts `ManualEnd`). */
export interface RunEnd {
  readonly runId: string;
  readonly succeeded: boolean;
  readonly code: string | null;
  readonly counters: Readonly<Record<string, number>>;
}

type Row = {
  run_id: string;
  input: string;
  op: string;
  started_at: number;
  outcome: string | null;
  code: string | null;
  finished_at: number | null;
  counters: string | null;
};
const COLUMNS = 'run_id, input, op, started_at, outcome, code, finished_at, counters';
const STARTED = "(outcome IS NULL OR outcome != 'refused')";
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
      code: fields.code ?? undefined,
      startedAt: iso(fields.startedAt),
      finishedAt: fields.finishedAt == null ? undefined : iso(fields.finishedAt),
      counters: fields.counters ?? {},
    }),
  );
}

/** Thrown when the ledger holds as many runs of the new one's kind as it may; ops.ts answers `unavailable`. */
export class LedgerFull extends Error {
  constructor() {
    super('unavailable');
  }
}

/**
 * The run ledger in MailsortState's SQLite (`op_runs`, store.ts). A run's row is written when it is accepted or refused,
 * and once more when its job ends (or a read finds it lost). Every lookup, prune and day count is on the primary key or
 * an index (`op_runs_day`, `op_runs_started`); the two bound counts (started, refused) scan the ledger, so a call reads
 * at most about MAX_RUNS + MAX_REFUSED rows.
 */
export class OpRunStore {
  private readonly store: Store;
  private readonly transact: <T>(fn: () => T) => T;
  private readonly host: BackupNowHost;

  constructor(store: Store, transact: <T>(fn: () => T) => T, host: BackupNowHost) {
    this.store = store;
    this.transact = transact;
    this.host = host;
  }

  private row(runId: string): Row | undefined {
    return this.store.one<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE run_id = ?`, runId);
  }

  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): catalog.OpRun | null {
    const row = this.row(request.runId);
    if (row === undefined) return null;
    if (row.input === key) return this.view(row, now);
    return answer({ runId: request.runId, op: request.op, state: 'refused', code: 'run_id_reused', startedAt: now, finishedAt: now });
  }

  /**
   * runOp: the recorded run of this run_id, or a new run that is refused or started. Throws InvalidInput, or LedgerFull
   * when the ledger holds as many runs of the new one's kind (started or refused) as it may.
   */
  run(input: unknown, now: number): catalog.OpRun {
    const request = parseRunOpInput(input);
    const key = inputKey(request);
    return this.transact(() => {
      const known = this.known(request, key, now);
      if (known !== null) return known;
      const started = this.store.count(`SELECT count(*) AS n FROM op_runs WHERE op = ? AND day = ? AND ${STARTED}`, request.op, day(now));
      const mode = MODE_OPERATIONS[request.op];
      const code = !OPERATIONS.includes(request.op)
        ? 'unknown_op'
        : mode !== undefined
          ? modeRefusal(request, this.host.ceiling())
          : backupNowRefusal(request, this.host.facts(now), started, now);
      this.store.run(`DELETE FROM op_runs WHERE outcome = 'refused' AND started_at < ?`, now - REFUSED_RETENTION_MS);
      // An old run without an end is settled as it is read (the current job's run stays), then goes with the others.
      for (const row of this.store.all<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL AND started_at < ?`, now - RUN_RETENTION_MS)) this.view(row, now);
      this.store.run(`DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at < ?`, now - RUN_RETENTION_MS);
      const held = this.store.count(`SELECT count(*) AS n FROM op_runs WHERE ${code === null ? STARTED : "outcome = 'refused'"}`);
      if (held >= (code === null ? MAX_RUNS : MAX_REFUSED)) throw new LedgerFull();
      this.store.run(
        `INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        request.runId,
        key,
        request.op,
        day(now),
        now,
        code === null ? null : 'refused',
        code,
        code === null ? null : now,
      );
      if (code === null && mode !== undefined) {
        // The owner's mode, as UpdateSettings writes it; a run that finds it already set changes nothing.
        const changed = this.host.setMode(mode, now) ? 1 : 0;
        this.store.run(
          `UPDATE op_runs SET outcome = 'succeeded', finished_at = ?, counters = ? WHERE run_id = ? AND outcome IS NULL`,
          now,
          JSON.stringify({ changed }),
          request.runId,
        );
      } else if (code === null) this.host.start(request.runId, now);
      const row = this.row(request.runId);
      if (row === undefined) throw new LedgerFull();
      return this.view(row, now);
    });
  }

  /** getOpRun: the run's current state, or null when this store has none (never started, or pruned). */
  read(runId: string, now: number): catalog.OpRun | null {
    return this.transact(() => {
      const row = this.row(runId);
      return row === undefined ? null : this.view(row, now);
    });
  }

  /** The backup's report of a backup_now job's end, in the transaction that stores it; only the first one is recorded. */
  finish(end: RunEnd, now: number): void {
    const code = end.succeeded ? null : isCatalogCode(end.code) ? end.code : 'backup_failed';
    this.store.run(
      `UPDATE op_runs SET outcome = ?, code = ?, finished_at = ?, counters = ? WHERE run_id = ? AND outcome IS NULL`,
      end.succeeded ? 'succeeded' : 'failed',
      code,
      now,
      JSON.stringify(end.succeeded ? end.counters : {}),
      end.runId,
    );
  }

  private view(row: Row, now: number): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome !== null) {
      return answer({
        ...base,
        state: row.outcome,
        code: row.code,
        finishedAt: row.finished_at,
        counters: row.counters === null ? {} : (JSON.parse(row.counters) as Record<string, number>),
      });
    }
    const progress = row.op === 'backup_now' ? this.host.progress(row.run_id) : null;
    if (progress !== null) return answer({ ...base, state: progress });
    // The job is gone without its end recorded: a restore of the backup this run was making (whose own ledger read it
    // as running), a binding that went away, or a bug. Recorded as failed, so the run never reads as running forever.
    const code = this.host.lost();
    this.store.run(`UPDATE op_runs SET outcome = 'failed', code = ?, finished_at = ? WHERE run_id = ? AND outcome IS NULL`, code, now, row.run_id);
    return answer({ ...base, state: 'failed', code, finishedAt: now });
  }
}

/**
 * ops.catalog.v1 for Watch (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the run ledger of the operations
 * Home starts and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`, following Mail Hero's
 * (mail-hero/cloudflare/src/native/ops-catalog.ts) and Storage's (storage/worker/src/op-runs.ts) because apps never
 * import each other. Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only, never a watch, a URL or page text. The
 * ledger is WatchState's SQLite table `op_runs` (store.ts), which the daily backup holds like every table; a refused run
 * is no data there (backup.ts `storeIsEmpty` never reads the table, and a restore's first step clears it). A run is
 * idempotent per run_id while it is kept (a started run RUN_RETENTION_MS, a refused one REFUSED_RETENTION_MS): the same
 * input answers the same run (a refused one too), another input is refused with `run_id_reused`. While a restore is
 * unfinished WatchState answers no run (state.ts): `unavailable`, with the ledger left as the restore fills it.
 *
 * Watch offers two operations here. `backup_now` (no target, no until): the daily backup's job (backup.ts) for this run,
 * marked manual, which the next alarm step starts. While its job copies the store (seconds; a minute or two when every
 * evidence object is copied for the first time) the scheduler waits (no check, delivery to Tasks or cleanup) and so does
 * every write, the owner's and WatchApi's (BACKUP_RUNNING), exactly as during the daily job. A manual backup never takes
 * one of the scheduled backups' places (only the newest manual backup is kept beside them), nor moves their schedule or
 * their failed jobs' retries. It is refused (never started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `backup_unconfigured` without the BACKUPS bucket, the deployment's only backup switch;
 * - `store_empty` when the store holds nothing a backup keeps (a new object waiting for its restore), which no job
 *   backs up;
 * - `daily_cap` when a backup_now run already started this UTC day, a failed one included;
 * - `busy` while a job runs, a manual one waits for its first step, or the scheduled one is due (it starts at the next
 *   alarm anyway);
 * - `recent_backup` when a complete backup finished less than RECENT_BACKUP_MS ago.
 * An accepted run reads `queued` until the alarm starts its job, `running` until the job ends, then `succeeded`
 * (counters `rows`, `parts`, `bytes`, `evidence_objects` and `evidence_missing` of its backup) or `failed` (the job's
 * failure code), recorded in the transaction that stores the job's end. A run whose job is gone without an end reads
 * `failed`: `run_lost` (a restore of the backup the run was making), or `backup_unconfigured` once the bucket's binding is
 * gone, which drops a job still queued. A job already copying when the binding goes stays: its run reads `running` and
 * ends with that job once the binding is back.
 *
 * `pause_checks` (T2, no target, an until within its untilMaxHours) pauses the scheduled checks of every watch until
 * `until` (contracts/ops-v1 IMPLEMENTATION.md §1): no scheduled check and no pending change's confirmation fetch runs
 * (scheduler.ts), while the owner's "check now", previews, notifications to Tasks, the daily sweep and backups go on. It
 * changes no watch: a watch the owner paused stays paused when it ends, and one the owner resumes meanwhile is checked
 * after it, so its end resumes exactly the checks it paused. The pause is three rows of `meta` (PAUSE_KEYS), beside the
 * guard's; a run whose until is after now sets it in place of the pause in force (the last writer wins, sooner or
 * later), one whose until is at or before now ends it now (counter `ended`, 1 when one was in force); either reads
 * `succeeded` at once, a pausing one with `effect_until`. It is refused with `invalid_argument` (a target, or no until)
 * and `until_too_far` (more than untilMaxHours ahead).
 */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { formatMatches, fromWireArguments, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import type { Store } from './store.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * What this code holds of an operation, as watch/app.toml `[[operations]]` declares it (docs/service-catalog.md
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
/** The operations WatchState runs over ops.catalog.v1; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // At most a day at a time: a watch then waits as long as under the guard's shed (ops-status.ts).
  pause_checks: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 24, perUtcDay: null, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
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
 * backup_now is refused with `recent_backup` when a complete backup finished less than this long ago. Watch backs up
 * once a day (backup_stale after three days): the window is shorter than the 24 hours between two daily backups, so a
 * day whose scheduled backup failed or did not run can always have one, and it spares a second pause of the scheduler
 * and the writes for a copy of a backup made earlier the same day. Mail Hero's window, so every app's backup_now reads
 * the same.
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
  /** Nothing a backup keeps (backup.ts storeIsEmpty). */
  readonly empty: boolean;
  /** A job runs, a manual one waits for its first step, or the scheduled one is due. */
  readonly active: boolean;
  /** When the last complete backup finished (ms), or null. */
  readonly lastComplete: number | null;
}
/** Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs of it that
 * were not refused. */
export function backupNowRefusal(input: Pick<RunOpInput, 'target' | 'until'>, facts: BackupNowFacts, startedToday: number, now: number): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (!facts.configured) return 'backup_unconfigured';
  if (facts.empty) return 'store_empty';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (facts.active) return 'busy';
  if (facts.lastComplete !== null && now - facts.lastComplete < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** Pure: why a pause_checks run may not start now (a refusal code), or null. An until at or before `now` ends the pause. */
export function pauseRefusal(input: Pick<RunOpInput, 'target' | 'until'>, now: number): string | null {
  if (input.target !== undefined || input.until === undefined) return 'invalid_argument';
  if (Date.parse(input.until) > now + OPERATION_TABLE.pause_checks.untilMaxHours * HOUR) return 'until_too_far';
  return null;
}

/** pause_checks' meta rows: the run that set the pause, its end and when the pause began (epoch ms). */
export const PAUSE_KEYS = { run: 'checks_paused_run', until: 'checks_paused_until', since: 'checks_paused_since' } as const;
/** pause_checks' pause in force at `now`: its end and when it began (a run that replaces it keeps that), or null. */
export function activePause(store: Pick<Store, 'getMeta'>, now: number): { until: number; since: number } | null {
  // One row read without a pause (none, or one that ended), a second only while one holds.
  const until = Number(store.getMeta(PAUSE_KEYS.until) ?? '');
  if (!Number.isFinite(until) || until <= now) return null;
  const since = Number(store.getMeta(PAUSE_KEYS.since) ?? '');
  return Number.isFinite(since) ? { until, since } : null;
}
/** A pause_checks run applied in its transaction: pause until `until`, or end the pause (until at or before now). */
function applyPause(store: Store, runId: string, until: number, now: number): Record<string, number> {
  const current = activePause(store, now);
  if (until > now) {
    store.setMeta(PAUSE_KEYS.run, runId);
    store.setMeta(PAUSE_KEYS.until, String(until));
    store.setMeta(PAUSE_KEYS.since, String(current?.since ?? now));
    return {};
  }
  store.run(`DELETE FROM meta WHERE key IN (?, ?, ?)`, PAUSE_KEYS.run, PAUSE_KEYS.until, PAUSE_KEYS.since);
  return { ended: current === null ? 0 : 1 };
}
/** A pause_checks run's end of its pause: its until when after the run started, null for an end run. A later run that
 * replaced or ended the pause leaves this as the run set it: the pause in force is the latest run's. */
function effectOf(row: Row): number | null {
  if (row.op !== 'pause_checks' || row.outcome !== 'succeeded') return null;
  const until = (JSON.parse(row.input) as { until?: string | null }).until;
  const time = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(time) && time > row.started_at ? time : null;
}

/** WatchState's side of backup_now (state.ts, over backup.ts). */
export interface BackupNowHost {
  facts(now: number): BackupNowFacts;
  /** Queues the run's manual job, inside the ledger's transaction once every check passed. */
  start(runId: string, now: number): void;
  /** The run's job while it waits or runs; null once it is neither (a queued one is dropped without the bucket). */
  progress(runId: string): 'queued' | 'running' | null;
  /** Why a run without an end and without a job ended: `run_lost`, or `backup_unconfigured` without the bucket. */
  lost(): string;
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
  effectUntil?: number | null;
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
      effectUntil: fields.effectUntil == null ? undefined : iso(fields.effectUntil),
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
 * The run ledger in WatchState's SQLite (`op_runs`, store.ts). A run's row is written when it is accepted or refused, and
 * once more when its job ends (or a read finds it lost). Every statement is on the primary key or an index
 * (`op_runs_day`, `op_runs_started`), so a call reads a few rows.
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
      const started = this.store.one<{ n: number }>(`SELECT count(*) AS n FROM op_runs WHERE op = ? AND day = ? AND ${STARTED}`, request.op, day(now))?.n ?? 0;
      const code = !OPERATIONS.includes(request.op)
        ? 'unknown_op'
        : request.op === 'pause_checks'
          ? pauseRefusal(request, now)
          : backupNowRefusal(request, this.host.facts(now), started, now);
      this.store.run(`DELETE FROM op_runs WHERE outcome = 'refused' AND started_at < ?`, now - REFUSED_RETENTION_MS);
      // An old run without an end is settled as it is read (the current job's run stays), then goes with the others.
      for (const row of this.store.all<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL AND started_at < ?`, now - RUN_RETENTION_MS)) this.view(row, now);
      this.store.run(`DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at < ?`, now - RUN_RETENTION_MS);
      const held = this.store.one<{ n: number }>(`SELECT count(*) AS n FROM op_runs WHERE ${code === null ? STARTED : "outcome = 'refused'"}`)?.n ?? 0;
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
      // A pause run ends here, with the pause it set or ended.
      if (code === null && request.op === 'pause_checks') {
        const counters = applyPause(this.store, request.runId, Date.parse(request.until ?? ''), now);
        this.store.run(
          `UPDATE op_runs SET outcome = 'succeeded', finished_at = ?, counters = ? WHERE run_id = ? AND outcome IS NULL`,
          now,
          JSON.stringify(counters),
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
        effectUntil: effectOf(row),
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

/**
 * ops.catalog.v1 for recall (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on the
 * `Ops` entrypoint (ops.ts) next to ops-v1, capability `op_catalog`. The ledger follows Mail Hero's
 * (mail-hero/cloudflare/src/native/ops-catalog.ts) and the links app's (links/worker/src/ops-catalog.ts), copied because
 * apps never import each other; it lives in RecallState's own SQLite (`op_runs`, store.ts schema 7), through the
 * metered Store, so its rows count toward the daily budgets like every other call's. Kept free of `cloudflare:workers`
 * so Node tests import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only, never a URL, host, title or text. A run is
 * idempotent per run_id while it is kept (a started run 30 days, a refused one a day): the same input answers the same
 * run (a refused one too), another input is refused with `run_id_reused`. The ledger is in no backup: the Dropbox
 * archive holds the change feed only (contracts/recall-archive-v1), and recall has no restore of its object.
 *
 * Two operations. `archive_sync_now` (no target, no until) starts the archive's next pass to Dropbox now
 * (backup.ts): RecallState brings its alarm forward, and the pass that begins the run skips recall's own backoff after
 * failures but keeps a wait Dropbox asked for (Retry-After: the run stays queued until it ends, and nothing wakes the
 * alarm before). The passes are the archive's own, with their bounds (ARCHIVE_SUBREQUESTS calls, ARCHIVE_PASS_MS of
 * wall time each, a minute apart while work is left); captures, searches and owner edits go on, while uploads and the
 * Dropbox connection's changes wait for each pass as they do for every archive pass (RecallState runs them one at a
 * time; the extension keeps its uploads in its outbox). Nothing at Dropbox is deleted or moved, and the daily alarm
 * keeps its hour. It is refused (never started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `archive_not_connected` while Dropbox is not connected (the switch of every archive pass);
 * - `daily_cap` when an archive_sync_now run already started this UTC day (a failed one too);
 * - `busy` while a run is still queued or running, or the archive is writing a backlog already (a pass is running, or
 *   the last one left work and the next comes within a minute, or a new target is being written);
 * - `up_to_date` when nothing waits for Dropbox: every change is in the archive and its state.json, so a pass would
 *   write nothing.
 * An accepted run is `queued` until its first pass begins, `running` while the passes that follow leave work, then
 * `succeeded` (counter `passes`) once a pass has written every change, or `failed` (counter `passes`, and the code the
 * pass recorded: a Dropbox or R2 failure, `dropbox_refused`, `archive_not_connected` when the connection went away,
 * `alarm_failed` when the alarm fails before the pass settles). The archive goes on retrying by itself after a failed
 * run.
 *
 * `pause_capture` (T2, no target, an until within its untilMaxHours) stops recording uploads until `until`
 * (contracts/ops-v1 IMPLEMENTATION.md §1): an upload is still read and answered as taken, so the extension drops its
 * items, and nothing of it is stored: the visits and texts captured meanwhile are lost for good. Searches, owner edits and
 * the archive go on. The pause is three meta rows (PAUSE_KEYS). A run whose until is after now sets it in place of the
 * pause in force (the last writer wins), one whose until is at or before now ends it now (counter `ended`, kept in the
 * row's `passes`); either reads `succeeded` at once, a pausing one with `effect_until`. It is refused with
 * `invalid_argument` (a target, or no until) and `until_too_far` (more than untilMaxHours ahead).
 */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_catalog_v1_op_catalog, OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { ErrorCode, ErrorCodeSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { formatMatches, fromWireArguments, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';
import { DAY, HOUR } from './limits.ts';
import type { Store } from './store.ts';

/**
 * What this code holds of an operation, as recall/app.toml `[[operations]]` declares it (docs/service-catalog.md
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
/** The operations recall runs; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  archive_sync_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // Half a day at most: what it stops is lost, never caught up later.
  pause_capture: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 12, perUtcDay: null, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** A finished run is kept this long after it started; within it a repeated run_id answers the recorded run. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/**
 * Safety bounds on the ledger within those windows: one for started runs (at most one a day, so about 30 are kept) and
 * one for refused runs, so a burst of refusals never blocks a run that may start. Lower than Mail Hero's: each row is a
 * few rows written against recall's own daily write budget (limits.ts DAILY_ROW_BUDGET), so a caller repeating refused
 * runs costs a bounded share of it.
 */
export const MAX_RUNS = 100;
export const MAX_REFUSED = 100;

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

/** Whether `value` is an ops.catalog.v1 `Code`: a pass's error code may be reported as it is. */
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

/** What archive_sync_now decides by: the archive's state (backup.ts `syncFacts`) at the moment of the decision. */
export interface ArchiveSyncFacts {
  readonly connected: boolean;
  readonly backlog: boolean;
  readonly pending: boolean;
}

/**
 * Pure: why archive_sync_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs that
 * were not refused; `open` says one of the ledger's runs is still queued or running.
 */
export function archiveSyncRefusal(input: Pick<RunOpInput, 'target' | 'until'>, archive: ArchiveSyncFacts, startedToday: number, open: boolean): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (!archive.connected) return 'archive_not_connected';
  if (startedToday >= OPERATION_TABLE.archive_sync_now.perUtcDay) return 'daily_cap';
  if (open || archive.backlog) return 'busy';
  if (!archive.pending) return 'up_to_date';
  return null;
}

/** Pure: why a pause_capture run may not start now (a refusal code), or null. An until at or before `now` ends the pause. */
export function pauseRefusal(input: Pick<RunOpInput, 'target' | 'until'>, now: number): string | null {
  if (input.target !== undefined || input.until === undefined) return 'invalid_argument';
  if (Date.parse(input.until) > now + OPERATION_TABLE.pause_capture.untilMaxHours * HOUR) return 'until_too_far';
  return null;
}
/** pause_capture's meta rows: the run that set the pause, its end and when the pause began (epoch ms). */
export const PAUSE_KEYS = { run: 'capture_paused_run', until: 'capture_paused_until', since: 'capture_paused_since' } as const;
/** pause_capture's pause in force at `now`: its end and when it began (a run that replaces it keeps that), or null. */
export function activePause(store: Pick<Store, 'getMeta'>, now: number): { until: number; since: number } | null {
  // One row read without a pause (none, or one that ended), a second only while one holds.
  const until = Number(store.getMeta(PAUSE_KEYS.until) ?? '');
  if (!Number.isFinite(until) || until <= now) return null;
  const since = Number(store.getMeta(PAUSE_KEYS.since) ?? '');
  return Number.isFinite(since) ? { until, since } : null;
}

/** How one archive pass ended (backup.ts PassResult's state). */
export type PassState = 'idle' | 'done' | 'more' | 'retry';

// A type, not an interface: SqlStorage's rows are records.
type Row = {
  run_id: string;
  input: string;
  op: string;
  started_at: number;
  /** 1 once the run's first pass began, 0 while it is queued. */
  phase: number;
  passes: number;
  outcome: string | null;
  code: string | null;
  finished_at: number | null;
};
const COLUMNS = 'run_id, input, op, started_at, phase, passes, outcome, code, finished_at';
const STARTED = "(outcome IS NULL OR outcome <> 'refused')";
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
      ...(fields.code ? { code: fields.code } : {}),
      startedAt: iso(fields.startedAt),
      ...(fields.finishedAt == null ? {} : { finishedAt: iso(fields.finishedAt) }),
      ...(fields.effectUntil == null ? {} : { effectUntil: iso(fields.effectUntil) }),
      counters: fields.counters ?? {},
    }),
  );
}
/** A pause_capture run's end of its pause: its until when after the run started, null for an end run. A later run that
 * replaced or ended the pause leaves this as the run set it: the pause in force is the latest run's. */
function effectOf(row: Row): number | null {
  const until = (JSON.parse(row.input) as { until?: string | null }).until;
  const time = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(time) && time > row.started_at ? time : null;
}

/**
 * runOp's answer, and whether a queued run waits for its first pass (RecallState then brings the alarm forward, unless
 * Dropbox asked to wait).
 */
export interface RunAnswer {
  readonly run: catalog.OpRun;
  readonly queued: boolean;
}

/**
 * The run ledger in RecallState's SQLite. A run's row is written when it is accepted or refused, when its first pass
 * begins, after each pass while it runs, and once more when it ends. Every method runs inside the caller's transaction:
 * runOp's in RecallState.runOp, the alarm's (begin, settle, fail) in RecallState.step.
 */
export class OpRunStore {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  private row(runId: string): Row | null {
    return this.store.one<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE run_id = ?`, runId) ?? null;
  }
  /** The run still queued or running (at most one: `busy` refuses another), or null. */
  private open(): Row | null {
    return this.store.one<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL ORDER BY started_at LIMIT 1`) ?? null;
  }
  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): RunAnswer | null {
    const row = this.row(request.runId);
    if (!row) return null;
    if (row.input === key) return { run: this.view(row), queued: row.outcome === null && row.phase === 0 };
    return { run: answer({ runId: request.runId, op: request.op, state: 'refused', code: 'run_id_reused', startedAt: now, finishedAt: now }), queued: false };
  }
  /**
   * runOp: the recorded run of this run_id, or a new run that is refused or accepted (queued). Throws invalid_input, or
   * unavailable when the ledger holds as many runs of the new one's kind (started or refused) as it may.
   */
  run(input: unknown, now: number, archive: ArchiveSyncFacts): RunAnswer {
    const request = parseRunOpInput(input);
    const key = inputKey(request);
    const known = this.known(request, key, now);
    if (known) return known;
    const pause = request.op === 'pause_capture';
    const started = pause ? 0 : this.store.count(`SELECT count(*) AS n FROM op_runs WHERE op = ? AND day = ? AND ${STARTED}`, request.op, day(now));
    const code = !OPERATIONS.includes(request.op)
      ? 'unknown_op'
      : pause
        ? pauseRefusal(request, now)
        : archiveSyncRefusal(request, archive, started, this.open() !== null);
    this.store.run(`DELETE FROM op_runs WHERE outcome = 'refused' AND started_at < ?`, now - REFUSED_RETENTION_MS);
    this.store.run(`DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at < ?`, now - RUN_RETENTION_MS);
    const held = this.store.count(`SELECT count(*) AS n FROM op_runs WHERE ${code ? "outcome = 'refused'" : STARTED}`);
    if (held >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
    // A pause run ends as it is recorded, with the pause it set or ended (its `ended` count in `passes`).
    const ended = pause && code === null ? this.applyPause(request.runId, Date.parse(request.until ?? ''), now) : 0;
    const settled = code !== null || pause;
    this.store.insert('op_runs', {
      run_id: request.runId,
      input: key,
      op: request.op,
      day: day(now),
      started_at: now,
      passes: ended,
      outcome: code ? 'refused' : pause ? 'succeeded' : null,
      code,
      finished_at: settled ? now : null,
    });
    const row = this.row(request.runId) ?? opsError('unavailable');
    return { run: this.view(row), queued: !settled };
  }
  /** pause_capture's run applied: pause until `until`, or end the pause (until at or before now); answers `ended`. */
  private applyPause(runId: string, until: number, now: number): number {
    const current = activePause(this.store, now);
    if (until > now) {
      this.store.setMeta(PAUSE_KEYS.run, runId);
      this.store.setMeta(PAUSE_KEYS.until, String(until));
      this.store.setMeta(PAUSE_KEYS.since, String(current?.since ?? now));
      return 0;
    }
    this.store.deleteMeta(PAUSE_KEYS.run, PAUSE_KEYS.until, PAUSE_KEYS.since);
    return current === null ? 0 : 1;
  }
  /** getOpRun: the run's current state, or null when this app has none (never started, or pruned). */
  read(runId: string): catalog.OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row) : null;
  }
  /** Whether a run waits for its first pass. */
  queued(): boolean {
    return this.open()?.phase === 0;
  }
  /**
   * Before an alarm's archive pass: a queued run begins with it when `mayTry` (no wait Dropbox asked for is ahead).
   * Answers whether one began now (RecallState then skips the archive's own backoff).
   */
  begin(mayTry: boolean): boolean {
    const row = this.open();
    if (row?.phase !== 0 || !mayTry) return false;
    this.store.update('op_runs', 'run_id', row.run_id, { phase: 1 });
    return true;
  }
  /**
   * After an alarm's archive pass: the running run goes on while the pass left work (`more`), succeeded once a pass wrote
   * everything (`done`), and failed otherwise, with the code the pass recorded (`failure`) or what its state says.
   */
  settle(pass: PassState, failure: string | null, now: number): void {
    const row = this.open();
    if (row?.phase !== 1) return;
    const passes = row.passes + 1;
    if (pass === 'more') this.store.update('op_runs', 'run_id', row.run_id, { passes });
    else if (pass === 'done') this.finish(row.run_id, 'succeeded', null, passes, now);
    else this.finish(row.run_id, 'failed', isCatalogCode(failure) ? failure : pass === 'idle' ? 'archive_not_connected' : 'archive_failed', passes, now);
  }
  /** The alarm pass failed before its archive pass ended: a running run failed with `code`. */
  fail(code: string, now: number): void {
    const row = this.open();
    if (row?.phase === 1) this.finish(row.run_id, 'failed', code, row.passes, now);
  }
  private finish(runId: string, outcome: 'succeeded' | 'failed', code: string | null, passes: number, now: number): void {
    this.store.update('op_runs', 'run_id', runId, { outcome, code, passes, finished_at: now });
  }
  private view(row: Row): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome === null) return answer({ ...base, state: row.phase === 1 ? 'running' : 'queued' });
    if (row.outcome === 'refused') return answer({ ...base, state: 'refused', code: row.code, finishedAt: row.finished_at });
    if (row.op === 'pause_capture') {
      const effectUntil = effectOf(row);
      return answer({ ...base, state: row.outcome, finishedAt: row.finished_at, effectUntil, counters: effectUntil === null ? { ended: row.passes } : {} });
    }
    return answer({ ...base, state: row.outcome, code: row.code, finishedAt: row.finished_at, counters: { passes: row.passes } });
  }
}

/**
 * ops.catalog.v1 for Model Router (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on
 * the `Ops` entrypoint (ops.ts) next to ops-v1, capability `op_catalog`. The ledger follows Mail Hero's
 * (mail-hero/cloudflare/src/native/ops-catalog.ts) and Storage's (storage/worker/src/op-runs.ts), copied because apps
 * never import each other. Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only. The run ledger is the RouterEngine object's
 * SQLite (`op_runs`), beside the daily backup's cursor: not D1, so never in a backup, and a restore into a new D1 and
 * body bucket leaves it as it was. A run is idempotent per run_id while it is kept (a started run 30 days, a refused one
 * a day): the same input answers the same run (a refused one too), another input is refused with `run_id_reused`.
 *
 * Two operations. `backup_now` (no target, no until) copies the request log now with the daily backup's own bounded
 * steps (backup.ts), under `manual/<start>/` instead of `daily/<date>/`. Its row holds the job's cursor while it runs, so
 * the run and its job are written together. Inference goes on meanwhile; as in the daily copy, a request that starts
 * during it is left for the next copy. A manual copy is never one of the daily ones: once it ends,
 * every other manual copy is deleted (only the newest complete one is kept beside them), and the daily job keeps its
 * cron time and its cursor. While a manual job runs, a daily job that is due waits and continues once it ended. It is
 * refused (never started) with
 * - `invalid_argument` when the input names a target or an until;
 * - `maintenance` in maintenance mode: a restore runs then (docs/backup.md), and a new manual copy would replace the
 *   older one being restored from;
 * - `daily_cap` when a backup_now run already started this UTC day (a failed one too);
 * - `busy` while a backup_now job runs, or a daily job advanced less than STALLED_MS ago (one whose Alarm retries ended
 *   is not running: a manual copy may then stand in for it);
 * - `recent_backup` when a complete backup (daily or manual) finished less than RECENT_BACKUP_MS ago.
 * There is no switch that keeps automatic backups off: the daily copy always runs. An accepted run is `queued` until the
 * Alarm takes its first step, `running` until the job ends, then `succeeded` (counters `requests`, `bodies` and
 * `body_bytes` of the copy, which is then the last complete backup Ops reports) or `failed` (a step's error code, or
 * `storage_error`, after MANUAL_ATTEMPTS failed steps in a row). `manualStep` takes those steps; it is here, not in the
 * Durable Object, so Node tests run its retries and cleanup on the real ledger.
 *
 * `pause_background_callers` (T2, no target, an until within its untilMaxHours) refuses every new inference of the
 * non-interactive callers (BACKGROUND_CALLERS: the apps' bindings and the machine credentials) until `until`
 * (contracts/ops-v1 IMPLEMENTATION.md §1), with a retryable `UNAVAILABLE`; the owner's console goes on, and so do calls
 * already running and the closing of a conversation. The pause is one row of the same SQLite (`ops_pause`): a run
 * whose until is after now sets it in place of the pause in force (the last writer wins), one whose until is at or
 * before now ends it now (counter `ended`); either reads `succeeded` at once, a pausing one with `effect_until`. It is
 * refused with `invalid_argument` (a target, or no until), `until_too_far` (more than untilMaxHours ahead) and
 * `maintenance` (an end too: the pause then ends by itself).
 */
import { create } from '@ziyixi/proto/protobuf';
import { OpCatalogService, OpRunSchema, RunOpInputSchema, type RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { ErrorCode, ErrorCodeSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWireArguments, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';
import { newBackup, type BackupCounts, type BackupCursor, type BackupStep } from './backup.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * What this code holds of an operation, as model-router/app.toml `[[operations]]` declares it (docs/service-catalog.md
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
/** The operations Model Router runs; any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // A day at most: the callers' own daily budgets start again within it.
  pause_background_callers: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 24, perUtcDay: null, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
/**
 * The callers pause_background_callers holds: every one the engine serves but the owner's console. The private app's
 * stateless route is not held: it reaches no Durable Object, and a pause read on it would add an engine request per
 * isolate every half minute while its pump runs; the private app paces itself by Home's usage instead.
 */
export const BACKGROUND_CALLERS: readonly string[] = ['mailsort', 'todofy', 'newsletter'];

/** Pure: why a pause_background_callers run may not start now (a refusal code), or null. An until at or before `now`
 * ends the pause. */
export function pauseRefusal(input: Pick<RunOpInput, 'target' | 'until'>, maintenance: boolean, now: number): string | null {
  if (input.target !== undefined || input.until === undefined) return 'invalid_argument';
  if (Date.parse(input.until) > now + OPERATION_TABLE.pause_background_callers.untilMaxHours * HOUR) return 'until_too_far';
  if (maintenance) return 'maintenance';
  return null;
}
/** pause_background_callers' pause while it is in force: its end and when it began (epoch ms). */
export interface CallerPause {
  readonly until: number;
  readonly since: number;
}
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** What this release supports (contracts/ops-v1 `capabilities`): operation runs, no guard. */
export const MODEL_ROUTER_CAPABILITIES = ['op_catalog'] as const;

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
 * day between two daily copies, so a day whose daily copy failed or never ran can always be copied by hand, and the
 * same window as the other apps' backup_now.
 */
export const RECENT_BACKUP_MS = 20 * 3_600_000;
/**
 * A daily job whose last step finished longer ago than this is not running: its steps are a second apart and the
 * Alarm's own retries after a failed step end within a few minutes, so it waits for the next Alarm or the next day.
 */
export const STALLED_MS = 15 * 60_000;
/**
 * A manual job fails after this many failed steps in a row, the next tried MANUAL_RETRY_MS after the last: the run's row
 * holds that time, and an Alarm that fires sooner (an open conversation's deadline, the daily cron) takes no step.
 */
export const MANUAL_ATTEMPTS = 5;
export const MANUAL_RETRY_MS = 60_000;
/** The Alarm takes the next step this long after one that succeeded (the daily job's own pace). */
export const NEXT_STEP_MS = 1_000;
/** backup.ts's step errors, which a failed run reports as they are; any other error is `storage_error`. */
export const STEP_ERRORS: readonly string[] = ['backup_invalid_body_key', 'backup_metadata_page_missing', 'backup_retained_body_missing'];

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

/** The code a failed manual step leaves on its run. */
export function stepErrorCode(error: unknown): string {
  return error instanceof Error && STEP_ERRORS.includes(error.message) ? error.message : 'storage_error';
}

/** What backup_now decides by, read from RouterEngine's storage at the moment of the decision. */
export interface BackupNowFacts {
  readonly maintenance: boolean;
  /** The daily job's cursor, when one exists (running, due, or stalled). */
  readonly daily: Pick<BackupCursor, 'started_ms' | 'stepped_ms'> | null;
  /** When the last complete backup (daily or manual) finished (epoch ms), or null before one. */
  readonly lastComplete: number | null;
}

/** Whether a daily job advanced less than STALLED_MS ago (or started then and has not stepped yet). */
export function dailyRunning(daily: BackupNowFacts['daily'], now: number): boolean {
  return daily !== null && now - (daily.stepped_ms ?? daily.started_ms) < STALLED_MS;
}

/**
 * Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs that were
 * not refused, `open` says a backup_now job is queued or running.
 */
export function backupNowRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  facts: BackupNowFacts,
  startedToday: number,
  open: boolean,
  now: number,
): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (facts.maintenance) return 'maintenance';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (open || dailyRunning(facts.daily, now)) return 'busy';
  if (facts.lastComplete !== null && now - facts.lastComplete < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** What backup_now reads and starts in the RouterEngine object (engine.ts). */
export interface BackupNowHost {
  /** The facts at the moment of the decision, from the object's own storage only. */
  facts(): Promise<BackupNowFacts>;
  /** Maintenance mode (pause_background_callers is refused in it too). */
  maintenance(): boolean;
  /** Called once every check passed, before the run is recorded: arms the Alarm at once. A rejection records nothing. */
  start(): Promise<void>;
}

/** The open backup_now job the Alarm steps next. */
export interface ManualJob {
  readonly runId: string;
  readonly cursor: BackupCursor;
  /** Failed steps in a row. */
  readonly attempts: number;
  /** After a failed step, when the next may be tried (epoch ms); null otherwise. */
  readonly retryAt: number | null;
}
/** A finished run whose cleanup (the other manual copies' deletion) is still to do. */
export interface ManualCleanup {
  readonly runId: string;
  readonly attempts: number;
  readonly retryAt: number | null;
}

/** When a job or cleanup that failed its last step may be tried again, if that is still ahead of `now`; else null. */
export function retryWait(item: { readonly retryAt: number | null }, now: number): number | null {
  return item.retryAt !== null && now < item.retryAt ? item.retryAt : null;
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
  /** 1 once the Alarm took a step of the run's job, 0 while it is queued. */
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
/** A succeeded pause run's end of its pause: its until when after the run started, null for an end run. A later run
 * that replaced or ended the pause leaves this as the run set it: the pause in force is the latest run's. */
function effectOf(row: Row): number | null {
  if (row.op !== 'pause_background_callers' || row.outcome !== 'succeeded') return null;
  const until = (JSON.parse(row.input) as { until?: string | null }).until;
  const time = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(time) && time > row.started_at ? time : null;
}

/**
 * The run ledger in RouterEngine's SQLite, which also holds each backup_now run's job: its copy's prefix, and its
 * cursor and failed attempts while it runs (the Alarm's steps write them), then its cleanup until the other manual
 * copies are deleted. Every change of a run is one statement, so a run and its job never disagree.
 */
export class OpRunStore {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS op_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,day TEXT NOT NULL,
      started_at INTEGER NOT NULL,job INTEGER NOT NULL DEFAULT 0,outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT,
      prefix TEXT,cursor TEXT,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER,cleanup INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
    // pause_background_callers' pause: at most one row; in force while now < until.
    storage.sql.exec('CREATE TABLE IF NOT EXISTS ops_pause(op TEXT PRIMARY KEY,run_id TEXT NOT NULL,until INTEGER NOT NULL,since INTEGER NOT NULL) WITHOUT ROWID');
  }
  /** pause_background_callers' pause in force at `now`, or null. */
  pause(now: number): CallerPause | null {
    const row = this.storage.sql
      .exec<{ until: number; since: number }>("SELECT until,since FROM ops_pause WHERE op='pause_background_callers'")
      .toArray()[0];
    return row && row.until > now ? { until: row.until, since: row.since } : null;
  }
  /** A pause run applied in its transaction: pause until `until`, or end the pause (until at or before now). */
  private applyPause(runId: string, until: number, now: number): Record<string, number> {
    const current = this.pause(now);
    if (until > now) {
      this.storage.sql.exec(
        "INSERT OR REPLACE INTO ops_pause(op,run_id,until,since) VALUES('pause_background_callers',?,?,?)",
        runId,
        until,
        current?.since ?? now,
      );
      return {};
    }
    this.storage.sql.exec("DELETE FROM ops_pause WHERE op='pause_background_callers'");
    return { ended: current ? 1 : 0 };
  }
  /** A new pause_background_callers run: refused, or recorded with the pause it set or ended, in one transaction. */
  private pauseRun(request: RunOpInput, key: string, now: number, maintenance: boolean): catalog.OpRun {
    return this.storage.transactionSync(() => {
      const again = this.known(request, key, now);
      if (again) return again;
      const code = pauseRefusal(request, maintenance, now);
      this.storage.sql.exec("DELETE FROM op_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec('DELETE FROM op_runs WHERE finished_at IS NOT NULL AND cleanup=0 AND started_at<?', now - RUN_RETENTION_MS);
      if (this.count(code ? "outcome='refused'" : STARTED) >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      const counters = code ? null : this.applyPause(request.runId, Date.parse(request.until ?? ''), now);
      this.storage.sql.exec(
        'INSERT INTO op_runs(run_id,input,op,day,started_at,outcome,code,finished_at,counters) VALUES(?,?,?,?,?,?,?,?,?)',
        request.runId,
        key,
        request.op,
        day(now),
        now,
        code ? 'refused' : 'succeeded',
        code,
        now,
        counters ? JSON.stringify(counters) : null,
      );
      const row = this.row(request.runId);
      return row ? this.view(row) : opsError('unavailable');
    });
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
  /** backup_now's refusal with this ledger's counts of the day's started runs and of an open one. */
  private refusal(request: RunOpInput, facts: BackupNowFacts, now: number): string | null {
    const started = this.count(`op=? AND day=? AND ${STARTED}`, request.op, day(now));
    return backupNowRefusal(request, facts, started, this.count('outcome IS NULL') > 0, now);
  }
  /**
   * runOp: the recorded run of this run_id, or a new run that is refused or started (with its job). Throws
   * invalid_input; unavailable when the ledger holds as many runs of the new one's kind (started or refused) as it may;
   * and the host's errors, before anything is recorded.
   */
  async run(input: unknown, now: number, host: BackupNowHost): Promise<catalog.OpRun> {
    const request = parseRunOpInput(input);
    const key = inputKey(request);
    const recorded = this.known(request, key, now);
    if (recorded) return recorded;
    if (request.op === 'pause_background_callers') return this.pauseRun(request, key, now, host.maintenance());
    const facts = OPERATIONS.includes(request.op) ? await host.facts() : null;
    let code = facts ? this.refusal(request, facts, now) : 'unknown_op';
    if (code === null) await host.start();
    return this.storage.transactionSync(() => {
      // Another call may have recorded this run_id, or started a run, while the reads yielded.
      const again = this.known(request, key, now);
      if (again) return again;
      if (code === null && facts) code = this.refusal(request, facts, now);
      this.storage.sql.exec("DELETE FROM op_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec('DELETE FROM op_runs WHERE finished_at IS NOT NULL AND cleanup=0 AND started_at<?', now - RUN_RETENTION_MS);
      if (this.count(code ? "outcome='refused'" : STARTED) >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      const job = code ? null : newBackup(now, 'manual');
      this.storage.sql.exec(
        'INSERT INTO op_runs(run_id,input,op,day,started_at,outcome,code,finished_at,prefix,cursor) VALUES(?,?,?,?,?,?,?,?,?,?)',
        request.runId,
        key,
        request.op,
        day(now),
        now,
        code ? 'refused' : null,
        code,
        code ? now : null,
        job?.prefix ?? null,
        job ? JSON.stringify(job) : null,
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
  /** The open backup_now job (at most one: a second is refused `busy`), or null. */
  job(): ManualJob | null {
    const row = this.storage.sql
      .exec<{ run_id: string; cursor: string; attempts: number; retry_at: number | null }>(
        'SELECT run_id,cursor,attempts,retry_at FROM op_runs WHERE outcome IS NULL AND cursor IS NOT NULL ORDER BY started_at LIMIT 1',
      )
      .toArray()[0];
    return row ? { runId: row.run_id, cursor: JSON.parse(row.cursor) as BackupCursor, attempts: row.attempts, retryAt: row.retry_at } : null;
  }
  /** A step of the job succeeded and returned its next cursor: the run is running. */
  advance(runId: string, cursor: BackupCursor): void {
    this.storage.sql.exec(
      'UPDATE op_runs SET job=1,cursor=?,attempts=0,retry_at=NULL WHERE run_id=? AND outcome IS NULL',
      JSON.stringify(cursor),
      runId,
    );
  }
  /** A step of the job failed `attempts` times in a row: the run is running and the same cursor is tried at `retryAt`. */
  retry(runId: string, attempts: number, retryAt: number): void {
    this.storage.sql.exec('UPDATE op_runs SET job=1,attempts=?,retry_at=? WHERE run_id=? AND outcome IS NULL', attempts, retryAt, runId);
  }
  /** The job's copy is complete: the run succeeded with its counts, and its cleanup is due. */
  succeed(runId: string, counts: BackupCounts, now: number): void {
    this.end(runId, 'succeeded', null, now, JSON.stringify({ requests: counts.requests, bodies: counts.bodies, body_bytes: counts.body_bytes }));
  }
  /** The job stopped: the run failed with `code`, and its cleanup (its own parts) is due. */
  fail(runId: string, code: string, now: number): void {
    this.end(runId, 'failed', code, now, null);
  }
  private end(runId: string, outcome: string, code: string | null, now: number, counters: string | null): void {
    this.storage.sql.exec(
      'UPDATE op_runs SET job=1,outcome=?,code=?,finished_at=?,counters=?,cursor=NULL,attempts=0,retry_at=NULL,cleanup=1 WHERE run_id=? AND outcome IS NULL',
      outcome,
      code,
      now,
      counters,
      runId,
    );
  }
  /** A finished run whose cleanup is still to do, or null. */
  cleanup(): ManualCleanup | null {
    const row = this.storage.sql
      .exec<{ run_id: string; attempts: number; retry_at: number | null }>(
        'SELECT run_id,attempts,retry_at FROM op_runs WHERE cleanup=1 ORDER BY started_at LIMIT 1',
      )
      .toArray()[0];
    return row ? { runId: row.run_id, attempts: row.attempts, retryAt: row.retry_at } : null;
  }
  /** A cleanup step deleted objects; more may remain. */
  cleanupStepped(runId: string): void {
    this.storage.sql.exec('UPDATE op_runs SET attempts=0,retry_at=NULL WHERE run_id=? AND cleanup=1', runId);
  }
  /**
   * The cleanup's step failed `attempts` times in a row, the next tried at `retryAt` (it stops after MANUAL_ATTEMPTS:
   * the next run's cleanup deletes the rest, or the daily prune once they are older than every daily copy kept).
   */
  cleanupFailed(runId: string, attempts: number, retryAt: number): void {
    if (attempts >= MANUAL_ATTEMPTS) this.cleaned(runId);
    else this.storage.sql.exec('UPDATE op_runs SET attempts=?,retry_at=? WHERE run_id=? AND cleanup=1', attempts, retryAt, runId);
  }
  /** The cleanup of this run is over. */
  cleaned(runId: string): void {
    this.storage.sql.exec('UPDATE op_runs SET cleanup=0,attempts=0,retry_at=NULL WHERE run_id=?', runId);
  }
  /** The manual copies a cleanup keeps: the newest complete one, and an open job's. */
  kept(): string[] {
    const newest = this.storage.sql
      .exec<{ prefix: string }>("SELECT prefix FROM op_runs WHERE outcome='succeeded' AND prefix IS NOT NULL ORDER BY started_at DESC LIMIT 1")
      .toArray();
    const open = this.storage.sql.exec<{ prefix: string }>('SELECT prefix FROM op_runs WHERE outcome IS NULL AND prefix IS NOT NULL').toArray();
    return [...newest, ...open].map((row) => row.prefix);
  }
  private view(row: Row): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome === null) return answer({ ...base, state: row.job ? 'running' : 'queued' });
    return answer({
      ...base,
      state: row.outcome,
      code: row.code,
      finishedAt: row.finished_at,
      effectUntil: effectOf(row),
      counters: row.counters ? (JSON.parse(row.counters) as Record<string, number>) : {},
    });
  }
}

/** What a manual step uses of the RouterEngine object (engine.ts): backup.ts's steps, its storage and its Alarm. */
export interface ManualStepHost {
  /** One bounded step of the job's copy (backup.ts `backupStep`); it rejects when the step failed. */
  step(cursor: BackupCursor): Promise<BackupStep>;
  /** One bounded step deleting the manual copies `kept` does not name; whether one may remain (`pruneManualStep`). */
  prune(kept: readonly string[]): Promise<boolean>;
  /** Records the finished copy as the last complete backup Ops reports. */
  complete(time: number, counts: BackupCounts): Promise<void>;
  /** Arms the Alarm at `time`, unless it is set sooner. */
  wakeAt(time: number): Promise<void>;
}

/**
 * One step of the open backup_now job, or of a finished one's cleanup; false when there is neither (the daily job's
 * turn). A failed step is tried again MANUAL_RETRY_MS later, and an Alarm before then takes no step and counts no
 * attempt; the job or cleanup stops after MANUAL_ATTEMPTS failed steps in a row. It never rejects for a step, so the
 * Alarm never throws for it and the daily job's own retries stay as they were.
 */
export async function manualStep(runs: OpRunStore, host: ManualStepHost, now: () => number = Date.now): Promise<boolean> {
  const job = runs.job();
  if (job) {
    const wait = retryWait(job, now());
    if (wait !== null) {
      await host.wakeAt(wait);
      return true;
    }
    let step: BackupStep;
    try {
      step = await host.step(job.cursor);
    } catch (error) {
      const attempts = job.attempts + 1;
      if (attempts < MANUAL_ATTEMPTS) {
        const retryAt = now() + MANUAL_RETRY_MS;
        runs.retry(job.runId, attempts, retryAt);
        await host.wakeAt(retryAt);
        return true;
      }
      runs.fail(job.runId, stepErrorCode(error), now());
      await host.wakeAt(now() + NEXT_STEP_MS);
      return true;
    }
    if (step.next) {
      runs.advance(job.runId, step.next);
    } else {
      // The last complete backup first: a run read as succeeded always has it (a repeated last step writes the same).
      const time = now();
      await host.complete(time, step.counts);
      runs.succeed(job.runId, step.counts, time);
    }
    await host.wakeAt(now() + NEXT_STEP_MS);
    return true;
  }
  const cleanup = runs.cleanup();
  if (!cleanup) return false;
  const wait = retryWait(cleanup, now());
  if (wait !== null) {
    await host.wakeAt(wait);
    return true;
  }
  try {
    if (await host.prune(runs.kept())) {
      runs.cleanupStepped(cleanup.runId);
      await host.wakeAt(now() + NEXT_STEP_MS);
      return true;
    }
    runs.cleaned(cleanup.runId);
  } catch {
    const retryAt = now() + MANUAL_RETRY_MS;
    runs.cleanupFailed(cleanup.runId, cleanup.attempts + 1, retryAt);
    await host.wakeAt(retryAt);
    return true;
  }
  await host.wakeAt(now() + NEXT_STEP_MS);
  return true;
}

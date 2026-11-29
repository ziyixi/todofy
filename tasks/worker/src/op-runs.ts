/**
 * ops.catalog.v1 for Tasks (proto/ops/catalog/v1/op_catalog.proto): the run ledger of the operations Home starts and
 * reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`, copied from Storage's (storage/worker/src/
 * op-runs.ts) because apps never import each other. Kept free of `cloudflare:workers` so Node tests import it.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only. The ledger is TaskJobs SQLite (`op_runs`,
 * jobs.ts), beside the backup's state: not D1, so never in a backup, and a restore into a new database leaves it as it
 * is. A run is idempotent per run_id while it is kept (a started run 30 days, a refused one a day): the same input
 * answers the same run (a refused one too), another input is refused with `run_id_reused`. Each operation's refusals,
 * its start and its progress belong to its host (backup-runner.ts `backupNowHost`, backup-verify.ts `verifyHost`);
 * the ledger records the answer once
 * a run ended, the first time a read finds it ended or, at the latest, when the operation's next run starts.
 */
import { create } from '@ziyixi/proto/protobuf';
import {
  file_ops_catalog_v1_op_catalog,
  OpCatalogService,
  OpRunSchema,
  RunOpInputSchema,
  type RunOpInput,
} from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { ErrorCode, ErrorCodeSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { formatMatches, fromWireArguments, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';

const DAY = 86_400_000;

/** What Ops.status() reports: the entrypoint answers ops.catalog.v1; Tasks has no guard. */
export const OPS_CAPABILITIES: readonly string[] = ['op_catalog'];

/** What this code holds of an operation, as tasks/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/op-runs.test.ts compares the two): its tier and undo kind, its target kind and the longest until it
 * takes (null: it refuses one), its own runs per UTC day and who may ask (null: anyone). */
export interface OperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly target: string | null;
  readonly untilMaxHours: number | null;
  readonly perUtcDay: number | null;
  readonly via: readonly catalog.RunOpInput['via'][] | null;
}
/** The operations TaskJobs hosts (jobs.ts keys its hosts by this table; backup-runner.ts and backup-verify.ts read the
 * daily cap here and refuse a target and an until themselves); any other op is refused with `unknown_op`. */
export const OPERATION_TABLE = {
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  backup_verify: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
} as const satisfies Readonly<Record<string, OperationFacts>>;
export type OperationId = keyof typeof OPERATION_TABLE;

/** A finished run is kept this long after it started; within it a repeated run_id answers the recorded run. */
export const RUN_RETENTION_MS = 30 * DAY;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY;
/** Safety bounds on the ledger within those windows, far above Home's use (backup_now starts at most once a day): one
 * for started runs and one for refused runs, so a burst of refusals never blocks a run that may start. */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;

const ERROR_CODES: readonly string[] = wireEnum(ErrorCodeSchema, ErrorCode).names;
/** ops.catalog.v1 rejects with ops-v1's codes, and getOpRun with `not_found` for a run this app has none of. */
export const OP_CATALOG_ERROR_CODES: readonly string[] = [...ERROR_CODES, 'not_found'];

/** What an ops-v1 method rejects with: the message crosses RPC intact (contracts/ops-v1). */
export function opsError(code: 'invalid_input' | 'busy' | 'unavailable'): never {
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

/** Whether `value` is an ops.catalog.v1 `Code`. */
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

/** Where a started run is, as its operation reports it; an ended one with its code and counters. */
export interface Progress {
  readonly state: 'queued' | 'running' | 'succeeded' | 'failed';
  readonly code?: string | null;
  readonly counters?: Record<string, number>;
  /** When an ended run ended, as its operation recorded it (ms). */
  readonly finishedAt?: number | null;
}

/** One operation's side of its runs (backup-runner.ts). */
export interface OpHost {
  /** Why `request` may not start now (a refusal code), or null; `startedToday` counts this UTC day's runs of the
   * operation that were not refused. */
  refusal(request: RunOpInput, startedToday: number, now: number): string | null;
  /** Starts the run, inside the ledger's transaction once every check passed. */
  start(request: RunOpInput, now: number): void;
  /** Where the run `runId` is now. */
  progress(runId: string): Progress;
}

/** The object's SQLite, as much of it as the ledger uses. */
export interface LedgerStorage {
  readonly sql: Pick<SqlStorage, 'exec'>;
  transactionSync<T>(closure: () => T): T;
}
// A type, not an interface: SqlStorage.exec's row type must be a record.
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
const COLUMNS = 'run_id,input,op,started_at,outcome,code,finished_at,counters';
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
      code: fields.code ?? undefined,
      startedAt: iso(fields.startedAt),
      finishedAt: fields.finishedAt == null ? undefined : iso(fields.finishedAt),
      counters: fields.counters ?? {},
    }),
  );
}

/** The run ledger in TaskJobs' SQLite. A run's row is written when it is accepted or refused, and once more when a
 * read (or the operation's next start) finds it ended. */
export class OpRunStore {
  private readonly storage: LedgerStorage;
  private readonly hosts: Readonly<Record<string, OpHost>>;
  constructor(storage: LedgerStorage, hosts: Readonly<Record<string, OpHost>>) {
    this.storage = storage;
    this.hosts = hosts;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS op_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,
      day TEXT NOT NULL,started_at INTEGER NOT NULL,outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
  }
  private row(runId: string): Row | null {
    return this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE run_id=?`, runId).toArray()[0] ?? null;
  }
  private count(where: string, ...bindings: string[]): number {
    return this.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM op_runs WHERE ${where}`, ...bindings).one().n;
  }
  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): catalog.OpRun | null {
    const row = this.row(request.runId);
    if (!row) return null;
    if (row.input === key) return this.view(row, now);
    return answer({
      runId: request.runId,
      op: request.op,
      state: 'refused',
      code: 'run_id_reused',
      startedAt: now,
      finishedAt: now,
    });
  }
  /** runOp: the recorded run of this run_id, or a new run that is refused or started. Throws invalid_input, or
   * unavailable when the ledger holds as many runs of the new one's kind (started or refused) as it may. */
  run(input: unknown, now: number): catalog.OpRun {
    const request = parseRunOpInput(input);
    const key = inputKey(request);
    return this.storage.transactionSync(() => {
      const known = this.known(request, key, now);
      if (known) return known;
      const host = this.hosts[request.op];
      const started = this.count(`op=? AND day=? AND ${STARTED}`, request.op, day(now));
      const code = host === undefined ? 'unknown_op' : host.refusal(request, started, now);
      this.storage.sql.exec("DELETE FROM op_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec('DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at<?', now - RUN_RETENTION_MS);
      if (this.count(code ? "outcome='refused'" : STARTED) >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      if (code === null && host !== undefined) {
        // The operation's earlier runs record how they ended before this start replaces what the host knows of them.
        for (const row of this.storage.sql
          .exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE op=? AND outcome IS NULL`, request.op)
          .toArray())
          this.view(row, now);
        host.start(request, now);
      }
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
      if (row === null) return opsError('unavailable');
      return this.view(row, now);
    });
  }
  /** getOpRun: the run's current state, or null when this app has none (never started, or pruned). */
  read(runId: string, now: number): catalog.OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row, now) : null;
  }
  /** The run as it is now; an ended run's end is recorded with the host's finish time, else `now`. */
  private view(row: Row, now: number): catalog.OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    if (row.outcome !== null) {
      return answer({
        ...base,
        state: row.outcome,
        code: row.code,
        finishedAt: row.finished_at,
        counters: row.counters ? (JSON.parse(row.counters) as Record<string, number>) : {},
      });
    }
    const progress: Progress = this.hosts[row.op]?.progress(row.run_id) ?? { state: 'failed', code: 'run_lost' };
    if (progress.state === 'queued' || progress.state === 'running') return answer({ ...base, state: progress.state });
    const code = progress.state === 'failed' ? (isCatalogCode(progress.code) ? progress.code : 'failed') : null;
    const counters = progress.counters ?? {};
    const finishedAt = progress.finishedAt ?? now;
    this.storage.sql.exec(
      'UPDATE op_runs SET outcome=?,code=?,finished_at=?,counters=? WHERE run_id=? AND outcome IS NULL',
      progress.state,
      code,
      finishedAt,
      JSON.stringify(counters),
      row.run_id,
    );
    return answer({ ...base, state: progress.state, code, finishedAt, counters });
  }
}

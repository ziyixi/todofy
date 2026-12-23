/**
 * The ops.catalog.v1 run ledger: the `op_runs` table in the app's own SQLite (a Durable Object's storage). A run's row
 * is written when it is accepted or refused, and once more when it ends: at once for an operation that is done when it
 * starts, when its job reports the end (`finish`), or when a read finds the job gone (its host's `progress`). A run is
 * idempotent per run_id while it is kept: the same input answers the same run (a refused one too), another input is
 * refused with `run_id_reused`. Every lookup, prune and day count is on the primary key or an index; the two bound
 * counts (started, refused) scan the ledger, so a call reads at most about MAX_RUNS + MAX_REFUSED rows.
 *
 * Whoever makes the ledger (`backupHost` of @ziyixi/backup-kit, for an app with a backup) keeps the operations (one
 * OpHost each) and when they may start, the transaction, and where the table lives (OP_RUNS_SCHEMA). Synchronous
 * throughout, so the whole decision runs inside one storage transaction.
 */
import { MAX_REFUSED, MAX_RUNS, REFUSED_RETENTION_MS, RUN_RETENTION_MS } from './operations.ts';
import {
  inputKey,
  isCatalogCode,
  LedgerFull,
  opRunAnswer,
  parseRunOpInput,
  utcDay,
  type OpRun,
  type RunOpInput,
} from './wire.ts';

/** The table and its two indexes: `backupHost` creates them, Watch in its own migrations. */
export const OP_RUNS_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS op_runs (
    run_id TEXT PRIMARY KEY, input TEXT NOT NULL, op TEXT NOT NULL, day TEXT NOT NULL, started_at INTEGER NOT NULL,
    outcome TEXT, code TEXT, finished_at INTEGER, counters TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs (op, day)`,
  `CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs (started_at)`,
];

export type SqlValue = string | number | null;
/** As much of the app's SQLite as the ledger uses (a Store's `all` and `run`, or `durableSql` over SqlStorage). */
export interface LedgerSql {
  all(query: string, ...params: SqlValue[]): readonly Record<string, unknown>[];
  run(query: string, ...params: SqlValue[]): unknown;
}
/** LedgerSql over a Durable Object's `ctx.storage.sql`. */
export function durableSql(sql: { exec(query: string, ...bindings: SqlValue[]): { toArray(): unknown[] } }): LedgerSql {
  return {
    all: (query, ...params) => sql.exec(query, ...params).toArray() as Record<string, unknown>[],
    run: (query, ...params) => sql.exec(query, ...params).toArray(),
  };
}

/** Where a started run without a recorded end is now, as its operation reports it. */
export interface Progress {
  readonly state: 'queued' | 'running' | 'succeeded' | 'failed';
  /** A failed run's code; one that is no ops.catalog.v1 Code becomes the ledger's failure code. */
  readonly code?: string | null;
  readonly counters?: Readonly<Record<string, number>>;
  /** When an ended run ended, as its operation recorded it (ms); the read's time otherwise. */
  readonly finishedAt?: number | null;
}
/** A recorded run, as an OpHost reads it. */
export interface LedgerRun {
  readonly runId: string;
  readonly op: string;
  /** The run's input identity (`inputKey`): its wire JSON. */
  readonly input: string;
  readonly startedAt: number;
}
/** One operation's side of its runs. */
export interface OpHost {
  /**
   * Why `request` may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs of the
   * operation that were not refused. Called inside the ledger's transaction.
   */
  refusal(request: RunOpInput, startedToday: number, now: number): string | null;
  /**
   * Starts the run, inside the ledger's transaction once every check passed and the run is recorded. Counters mean the
   * operation is done: the run reads `succeeded` with them at once. Nothing means a job carries it on.
   */
  start(request: RunOpInput, now: number): Readonly<Record<string, number>> | undefined;
  /** Where a started run without a recorded end is now. Without it such a run has lost its job: failed, `run_lost`. */
  progress?(runId: string, now: number): Progress;
  /** A succeeded run's effect end (a pause's until), or null. */
  effectUntil?(run: LedgerRun): number | null;
}
/** How a run's job ended, reported by the job (in the transaction that stores the end). */
export interface RunEnd {
  readonly runId: string;
  readonly succeeded: boolean;
  readonly code: string | null;
  /** The run's counters; a failed run keeps them only with `countsOnFailure` (a verification's checked counts). */
  readonly counters: Readonly<Record<string, number>>;
  readonly countsOnFailure?: boolean;
}
export interface OpLedgerOptions {
  readonly sql: LedgerSql;
  /** Runs `fn` in one storage transaction (ctx.storage.transactionSync, or the app's own). */
  readonly transact: <T>(fn: () => T) => T;
  /** The app's operations; any other op is refused with `unknown_op`. */
  readonly hosts: Readonly<Record<string, OpHost>>;
  /** A failed run's code when its job reports one that is no ops.catalog.v1 Code. Default `failed`. */
  readonly failureCode?: string;
}

// A type, not an interface: SQL rows are records.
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
const LOST: Progress = { state: 'failed', code: 'run_lost' };

export class OpLedger {
  private readonly sql: LedgerSql;
  private readonly transact: <T>(fn: () => T) => T;
  private readonly hosts: Readonly<Record<string, OpHost>>;
  private readonly failureCode: string;

  constructor(options: OpLedgerOptions) {
    this.sql = options.sql;
    this.transact = options.transact;
    this.hosts = options.hosts;
    this.failureCode = options.failureCode ?? 'failed';
  }

  private host(op: string): OpHost | undefined {
    return Object.hasOwn(this.hosts, op) ? this.hosts[op] : undefined;
  }
  private rows(query: string, ...params: SqlValue[]): Row[] {
    return this.sql.all(query, ...params) as unknown as Row[];
  }
  private row(runId: string): Row | undefined {
    return this.rows(`SELECT ${COLUMNS} FROM op_runs WHERE run_id = ?`, runId)[0];
  }
  private count(where: string, ...params: SqlValue[]): number {
    return Number(this.sql.all(`SELECT count(*) AS n FROM op_runs WHERE ${where}`, ...params)[0]?.['n'] ?? 0);
  }

  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): OpRun | null {
    const row = this.row(request.runId);
    if (row === undefined) return null;
    if (row.input === key) return this.view(row, now);
    return opRunAnswer({
      runId: request.runId,
      op: request.op,
      state: 'refused',
      code: 'run_id_reused',
      startedAt: now,
      finishedAt: now,
    });
  }

  /**
   * runOp: the recorded run of this run_id, or a new run that is refused or started. Throws InvalidInput for an input
   * the contract refuses, LedgerFull when the ledger holds as many runs of the new one's kind (started or refused) as
   * it may, and whatever the host throws (nothing recorded then).
   */
  run(input: unknown, now: number): OpRun {
    const request = parseRunOpInput(input);
    const key = inputKey(request);
    return this.transact(() => {
      const known = this.known(request, key, now);
      if (known !== null) return known;
      const host = this.host(request.op);
      const started = this.count(`op = ? AND day = ? AND ${STARTED}`, request.op, utcDay(now));
      const code = host === undefined ? 'unknown_op' : host.refusal(request, started, now);
      this.sql.run(`DELETE FROM op_runs WHERE outcome = 'refused' AND started_at < ?`, now - REFUSED_RETENTION_MS);
      // An old run without an end is settled as it is read (a job still on it stays), then goes with the others.
      for (const row of this.rows(
        `SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL AND started_at < ?`,
        now - RUN_RETENTION_MS,
      )) {
        this.view(row, now);
      }
      this.sql.run(`DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at < ?`, now - RUN_RETENTION_MS);
      const held = this.count(code === null ? STARTED : "outcome = 'refused'");
      if (held >= (code === null ? MAX_RUNS : MAX_REFUSED)) throw new LedgerFull();
      // The operation's earlier runs record how they ended before this start replaces what its host knows of them.
      if (code === null) {
        for (const row of this.rows(`SELECT ${COLUMNS} FROM op_runs WHERE op = ? AND outcome IS NULL`, request.op))
          this.view(row, now);
      }
      this.sql.run(
        `INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        request.runId,
        key,
        request.op,
        utcDay(now),
        now,
        code === null ? null : 'refused',
        code,
        code === null ? null : now,
      );
      if (code === null && host !== undefined) {
        const counters = host.start(request, now);
        if (counters !== undefined) {
          this.sql.run(
            `UPDATE op_runs SET outcome = 'succeeded', finished_at = ?, counters = ? WHERE run_id = ? AND outcome IS NULL`,
            now,
            JSON.stringify(counters),
            request.runId,
          );
        }
      }
      const row = this.row(request.runId);
      if (row === undefined) throw new LedgerFull();
      return this.view(row, now);
    });
  }

  /** getOpRun: the run's current state, or null when the app has none (never started, or pruned). */
  read(runId: string, now: number): OpRun | null {
    return this.transact(() => {
      const row = this.row(runId);
      return row === undefined ? null : this.view(row, now);
    });
  }

  /** A job's report of its run's end, in the transaction that stores the job's end; only the first one is recorded. */
  finish(end: RunEnd, now: number): void {
    const code = end.succeeded ? null : isCatalogCode(end.code) ? end.code : this.failureCode;
    this.sql.run(
      `UPDATE op_runs SET outcome = ?, code = ?, finished_at = ?, counters = ? WHERE run_id = ? AND outcome IS NULL`,
      end.succeeded ? 'succeeded' : 'failed',
      code,
      now,
      JSON.stringify(end.succeeded || end.countsOnFailure === true ? end.counters : {}),
      end.runId,
    );
  }

  /** The run as it is now; a run whose operation reports its end is recorded with it. */
  private view(row: Row, now: number): OpRun {
    const base = { runId: row.run_id, op: row.op, startedAt: row.started_at };
    const host = this.host(row.op);
    if (row.outcome !== null) {
      const effect =
        row.outcome === 'succeeded' && host?.effectUntil !== undefined
          ? host.effectUntil({ runId: row.run_id, op: row.op, input: row.input, startedAt: row.started_at })
          : null;
      return opRunAnswer({
        ...base,
        state: row.outcome,
        code: row.code,
        finishedAt: row.finished_at,
        effectUntil: effect,
        counters: row.counters === null ? {} : (JSON.parse(row.counters) as Record<string, number>),
      });
    }
    const progress = host?.progress?.(row.run_id, now) ?? LOST;
    if (progress.state === 'queued' || progress.state === 'running')
      return opRunAnswer({ ...base, state: progress.state });
    // The job ended, or is gone without its end recorded (a restore of the backup the run was making, a binding that
    // went away, a bug): recorded now, so the run never reads as running forever.
    const code = progress.state === 'failed' ? (isCatalogCode(progress.code) ? progress.code : this.failureCode) : null;
    const counters = progress.counters ?? {};
    const finishedAt = progress.finishedAt ?? now;
    this.sql.run(
      `UPDATE op_runs SET outcome = ?, code = ?, finished_at = ?, counters = ? WHERE run_id = ? AND outcome IS NULL`,
      progress.state,
      code,
      finishedAt,
      JSON.stringify(counters),
      row.run_id,
    );
    return opRunAnswer({ ...base, state: progress.state, code, finishedAt, counters });
  }
}

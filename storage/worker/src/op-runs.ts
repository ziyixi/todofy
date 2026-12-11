/**
 * ops.catalog.v1 for Storage (proto/ops/catalog/v1/op_catalog.proto): the run ledger of the operations Home starts and
 * reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The rules every app's ledger shares (input parsing,
 * codes, answers, retention and bounds) are packages/ops-kit's.
 *
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and every answer is written by the wire codec
 * (`toWire`): codes, timestamps, counts and the run's own identifiers only. The ledger is StorageState SQLite
 * (`op_runs`). A run is idempotent per run_id while it is kept (a started run 30 days, a refused one a day): the same
 * input answers the same run (a refused one too), another input is refused with `run_id_reused`. Each operation's
 * refusals, its start and its progress belong to its host (state.ts); the ledger records the answer once a run ended.
 */
import {
  inputKey,
  isCatalogCode,
  MAX_REFUSED,
  MAX_RUNS,
  opRunAnswer as answer,
  type OperationFacts,
  type OpRun,
  opsError,
  parseRunId,
  parseRunOpInput,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type RunOpInput,
  utcDay as day,
} from '@ziyixi/ops-kit';

export {
  isCatalogCode,
  MAX_REFUSED,
  MAX_RUNS,
  opsError,
  parseRunId,
  parseRunOpInput,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
};
/** What this code holds of an operation, as storage/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/ops.test.ts compares the two). */
export type { OperationFacts };
/** The operations StorageState hosts (state.ts, keyed by this table, reads the daily cap here and refuses a target, an
 * until and a caller itself); any other op is refused with `unknown_op`. The target `manifest` is
 * `<namespace>:<manifest id>` (cleanup.ts `parseTarget`). */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  scan_sizes: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  cleanup_by_manifest: { tier: 'T2', undo: 'manual', target: 'manifest', untilMaxHours: null, perUtcDay: null, via: ['owner_home'] },
  restore_trash: { tier: 'T2', undo: 'manual', target: 'manifest', untilMaxHours: null, perUtcDay: null, via: ['owner_home'] },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
export type OperationId = keyof typeof OPERATION_TABLE;

/** Where a started run is, as its operation reports it; an ended one with its code and counters. */
export interface Progress {
  readonly state: 'queued' | 'running' | 'succeeded' | 'failed';
  readonly code?: string | null;
  readonly counters?: Record<string, number>;
}

/** One operation's side of its runs (state.ts). */
export interface OpHost {
  /** Why `request` may not start now (a refusal code), or null; `startedToday` counts this UTC day's runs of the
   * operation that were not refused. */
  refusal(request: RunOpInput, startedToday: number, now: number): string | null;
  /** Starts the run, inside the ledger's transaction once every check passed; answers what progress() reads it by. */
  start(request: RunOpInput, now: number): string;
  /** Where the run started as `ref` is now. */
  progress(ref: string, now: number): Progress;
}

interface Storage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}
type Row = {
  run_id: string;
  input: string;
  op: string;
  started_at: number;
  ref: string;
  outcome: string | null;
  code: string | null;
  finished_at: number | null;
  counters: string | null;
};
const COLUMNS = 'run_id,input,op,started_at,ref,outcome,code,finished_at,counters';
const STARTED = "(outcome IS NULL OR outcome<>'refused')";

/** The run ledger in StorageState's SQLite. A run's row is written when it is accepted or refused, and once more the
 * first time a read finds it ended. */
export class OpRunStore {
  private readonly storage: Storage;
  private readonly hosts: Readonly<Record<string, OpHost>>;
  constructor(storage: Storage, hosts: Readonly<Record<string, OpHost>>) {
    this.storage = storage;
    this.hosts = hosts;
    storage.sql
      .exec(`CREATE TABLE IF NOT EXISTS op_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,day TEXT NOT NULL,
      started_at INTEGER NOT NULL,ref TEXT NOT NULL DEFAULT '',outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
  }
  private row(runId: string): Row | null {
    return this.storage.sql.exec<Row>(`SELECT ${COLUMNS} FROM op_runs WHERE run_id=?`, runId).toArray()[0] ?? null;
  }
  /** The recorded run of this run_id: its state for the same input, `run_id_reused` for another; null when new. */
  private known(request: RunOpInput, key: string, now: number): OpRun | null {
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
  run(input: unknown, now: number): OpRun {
    const request = parseRunOpInput(input),
      key = inputKey(request);
    return this.storage.transactionSync(() => {
      const known = this.known(request, key, now);
      if (known) return known;
      const host = this.hosts[request.op];
      const started = this.storage.sql
        .exec<{ n: number }>(`SELECT count(*) n FROM op_runs WHERE op=? AND day=? AND ${STARTED}`, request.op, day(now))
        .one().n;
      const code = host === undefined ? 'unknown_op' : host.refusal(request, started, now);
      this.storage.sql.exec("DELETE FROM op_runs WHERE outcome='refused' AND started_at<?", now - REFUSED_RETENTION_MS);
      this.storage.sql.exec(
        'DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at<?',
        now - RUN_RETENTION_MS,
      );
      const held = this.storage.sql
        .exec<{ n: number }>(`SELECT count(*) n FROM op_runs WHERE ${code ? "outcome='refused'" : STARTED}`)
        .one().n;
      if (held >= (code ? MAX_REFUSED : MAX_RUNS)) opsError('unavailable');
      const ref = code || host === undefined ? '' : host.start(request, now);
      this.storage.sql.exec(
        'INSERT INTO op_runs(run_id,input,op,day,started_at,ref,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?,?)',
        request.runId,
        key,
        request.op,
        day(now),
        now,
        ref,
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
  read(runId: string, now: number): OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row, now) : null;
  }
  private view(row: Row, now: number): OpRun {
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
    const progress: Progress = this.hosts[row.op]?.progress(row.ref, now) ?? { state: 'failed', code: 'run_lost' };
    if (progress.state === 'queued' || progress.state === 'running') return answer({ ...base, state: progress.state });
    const code = progress.state === 'failed' ? (isCatalogCode(progress.code) ? progress.code : 'failed') : null;
    const counters = progress.counters ?? {};
    this.storage.sql.exec(
      'UPDATE op_runs SET outcome=?,code=?,finished_at=?,counters=? WHERE run_id=? AND outcome IS NULL',
      progress.state,
      code,
      now,
      JSON.stringify(counters),
      row.run_id,
    );
    return answer({ ...base, state: progress.state, code, finishedAt: now, counters });
  }
}

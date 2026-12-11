/**
 * ops.catalog.v1 for Personal MCP (proto/ops/catalog/v1/op_catalog.proto): the run ledger of the operations Home starts
 * and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The ledger, the strict input reading and the
 * refusal order every app shares are @ziyixi/ops-kit's; this module holds Personal MCP's operations. Kept free of
 * `cloudflare:workers` so Node tests import it directly.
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
import {
  backupNowRefusal as sharedBackupNowRefusal,
  durableSql,
  OpLedger,
  type OperationFacts,
  type OpRun,
  type RunEnd,
  type RunOpInput,
} from '@ziyixi/ops-kit';

export {
  MAX_REFUSED,
  MAX_RUNS,
  opsError,
  parseRunId,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type OperationFacts,
  type RunEnd,
} from '@ziyixi/ops-kit';

/** The operations SubscriptionStore runs, as personal-mcp/app.toml `[[operations]]` declares them (test/ops.test.ts
 * compares the two); any other op is refused with `unknown_op`. */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  backup_verify: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);

/** What backup_now decides by, at the moment of the decision (backup.ts `manualFacts`, with a running verification). */
export interface BackupNowFacts {
  readonly configured: boolean;
  readonly empty: boolean;
  readonly active: boolean;
  readonly lastComplete: number | null;
}
/** Pure: why backup_now may not start now (a refusal code), or null. `startedToday` counts this UTC day's runs of it
 * that were not refused. */
export function backupNowRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  facts: BackupNowFacts,
  startedToday: number,
  now: number,
): string | null {
  const blocked = !facts.configured ? 'backup_unconfigured' : facts.empty ? 'store_empty' : null;
  return sharedBackupNowRefusal(
    input,
    {
      blocked,
      startedToday,
      perUtcDay: OPERATION_TABLE.backup_now.perUtcDay,
      active: facts.active,
      lastComplete: facts.lastComplete,
    },
    now,
  );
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
export function verifyRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  facts: VerifyFacts,
  startedToday: number,
): string | null {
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

interface Storage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

/** An operation's job seen by the ledger: started in the ledger's transaction, a run whose job is gone without its end
 * recorded (a restore of the backup this run was making, or a bug) is failed with `run_lost`. */
function jobHost<Facts>(
  host: OperationHost<Facts>,
  refusal: (request: RunOpInput, facts: Facts, startedToday: number, now: number) => string | null,
) {
  return {
    refusal: (request: RunOpInput, startedToday: number, now: number) =>
      refusal(request, host.facts(), startedToday, now),
    start: (request: RunOpInput, now: number) => {
      host.start(request.runId, now);
      return undefined;
    },
    progress: (runId: string) => {
      const state = host.progress(runId);
      return state === null ? { state: 'failed' as const, code: 'run_lost' } : { state };
    },
  };
}

/**
 * The run ledger in SubscriptionStore's SQLite, @ziyixi/ops-kit's OpLedger over Personal MCP's two operations. The
 * table keeps its rowid: the backup reads every table by rowid. A job end that names no catalog code is recorded as
 * `backup_failed`; a failed verification keeps the counters of what it checked.
 */
export class OpRunStore {
  private readonly ledger: OpLedger;
  /** Without `verify` (a test of backup_now's ledger alone), backup_verify is refused `unknown_op`. */
  constructor(storage: Storage, backupNow: BackupNowHost, verify: VerifyHost | null = null) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS op_runs (
      run_id TEXT PRIMARY KEY, input TEXT NOT NULL, op TEXT NOT NULL, day TEXT NOT NULL, started_at INTEGER NOT NULL,
      outcome TEXT, code TEXT, finished_at INTEGER, counters TEXT
    )`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
    this.ledger = new OpLedger({
      sql: durableSql(storage.sql),
      transact: (fn) => storage.transactionSync(fn),
      failureCode: 'backup_failed',
      hosts: {
        backup_now: jobHost(backupNow, backupNowRefusal),
        ...(verify === null
          ? {}
          : {
              backup_verify: jobHost(verify, (request, facts, startedToday) =>
                verifyRefusal(request, facts, startedToday),
              ),
            }),
      },
    });
  }
  /** runOp: see OpLedger.run. Throws invalid_input, or unavailable when the ledger holds as many runs of the new one's
   * kind (started or refused) as it may. */
  run(input: unknown, now: number): OpRun {
    return this.ledger.run(input, now);
  }
  /** getOpRun: the run's current state, or null when this store has none (never started, or pruned). */
  read(runId: string, now: number): OpRun | null {
    return this.ledger.read(runId, now);
  }
  /** A job's report of its run's end, in the transaction that stores it; only the first one is recorded. */
  finishRun(end: RunEnd, now: number): void {
    this.ledger.finish(end, now);
  }
}

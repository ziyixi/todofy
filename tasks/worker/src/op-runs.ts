/**
 * ops.catalog.v1 for Tasks (proto/ops/catalog/v1/op_catalog.proto): the run ledger of the operations Home starts and
 * reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The ledger and the strict input reading are
 * @ziyixi/ops-kit's; this module holds Tasks' operation table. Kept free of `cloudflare:workers` so Node tests import it.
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
import { durableSql, OpLedger, type OperationFacts, type OpRun, type Progress, type RunOpInput } from '@ziyixi/ops-kit';

export {
  isCatalogCode,
  MAX_REFUSED,
  MAX_RUNS,
  OP_CATALOG_ERROR_CODES,
  opsCall,
  opsError,
  parseRunId,
  parseRunOpInput,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type OperationFacts,
  type Progress,
} from '@ziyixi/ops-kit';

/** What Ops.status() reports: the entrypoint answers ops.catalog.v1; Tasks has no guard. */
export const OPS_CAPABILITIES: readonly string[] = ['op_catalog'];

/** The operations TaskJobs hosts, as tasks/app.toml `[[operations]]` declares them (test/op-runs.test.ts compares the
 * two; jobs.ts keys its hosts by this table; backup-runner.ts and backup-verify.ts read the daily cap here and refuse a
 * target and an until themselves); any other op is refused with `unknown_op`. */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  backup_verify: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
export type OperationId = keyof typeof OPERATION_TABLE;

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

/** The run ledger in TaskJobs' SQLite, @ziyixi/ops-kit's OpLedger over Tasks' operations. A run's row is written when
 * it is accepted or refused, and once more when a read (or the operation's next start) finds it ended. */
export class OpRunStore {
  private readonly ledger: OpLedger;
  constructor(storage: LedgerStorage, hosts: Readonly<Record<string, OpHost>>) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS op_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,
      day TEXT NOT NULL,started_at INTEGER NOT NULL,outcome TEXT,code TEXT,finished_at INTEGER,counters TEXT) WITHOUT ROWID`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs(op,day)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs(started_at)');
    this.ledger = new OpLedger({
      sql: durableSql(storage.sql),
      transact: (fn) => storage.transactionSync(fn),
      hosts: Object.fromEntries(
        Object.entries(hosts).map(([op, host]) => [
          op,
          {
            refusal: (request: RunOpInput, startedToday: number, now: number) =>
              host.refusal(request, startedToday, now),
            start: (request: RunOpInput, now: number) => {
              host.start(request, now);
              return undefined;
            },
            progress: (runId: string) => host.progress(runId),
          },
        ]),
      ),
    });
  }
  /** runOp: the recorded run of this run_id, or a new run that is refused or started. Throws invalid_input, or
   * unavailable when the ledger holds as many runs of the new one's kind (started or refused) as it may. */
  run(input: unknown, now: number): OpRun {
    return this.ledger.run(input, now);
  }
  /** getOpRun: the run's current state, or null when this app has none (never started, or pruned). */
  read(runId: string, now: number): OpRun | null {
    return this.ledger.read(runId, now);
  }
}

/**
 * ops.catalog.v1 for the links app (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on
 * the `Ops` entrypoint (ops.ts) next to ops-v1, capability `op_catalog`. The rules every app's ledger shares (input
 * parsing, codes, answers, retention, bounds and backup_now's refusal order) are packages/ops-kit's. Kept free of
 * `cloudflare:workers` so Node tests import it directly.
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
import {
  backupNowRefusal as sharedBackupNowRefusal,
  inputKey,
  isCatalogCode,
  MAX_REFUSED,
  MAX_RUNS,
  OP_CATALOG_ERROR_CODES,
  opRunAnswer as answer,
  type OperationFacts,
  type OpRun,
  opsCall,
  opsError,
  parseRunId,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type RunOpInput,
  utcDay as day,
} from '@ziyixi/ops-kit';
import type { BackupRun, ManualEnd } from './backup-runner.ts';

export {
  isCatalogCode,
  MAX_REFUSED,
  MAX_RUNS,
  OP_CATALOG_ERROR_CODES,
  opsCall,
  opsError,
  parseRunId,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
};
/**
 * What this code holds of an operation, as links/app.toml `[[operations]]` declares it (docs/service-catalog.md
 * "Operations"; test/ops-catalog.test.ts compares the two).
 */
export type { OperationFacts };
/** The operations the links app runs; any other op is refused with `unknown_op`. */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);

/** What backup_now decides by in state.json (backup-runner.ts `backupNowState`). */
export interface BackupNowState {
  /** A job runs, or one is due now: the daily slot came, or there is no state yet (the next Alarm starts one at once). */
  readonly busy: boolean;
  /** When the newest complete backup finished (epoch ms), or null before one. */
  readonly lastComplete: number | null;
}

/**
 * Pure: why backup_now may not start now (a refusal code), or null. The ledger's `startedToday` counts this UTC day's
 * runs that were not refused, its `open` says one of the ledger's runs is still queued or running; `backup` is null
 * while state.json is not read yet, and the rules that need it are then left out.
 */
export function backupNowRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  ledger: { readonly configured: boolean; readonly startedToday: number; readonly open: boolean },
  backup: BackupNowState | null,
  now: number,
): string | null {
  return sharedBackupNowRefusal(
    input,
    {
      blocked: ledger.configured ? null : 'backup_unconfigured',
      startedToday: ledger.startedToday,
      perUtcDay: OPERATION_TABLE.backup_now.perUtcDay,
      active: ledger.open || backup?.busy === true,
      lastComplete: backup?.lastComplete ?? null,
    },
    now,
  );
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

/**
 * The run ledger in LinksBackup's SQLite. A run's row is written when it is accepted or refused, again when its job
 * starts and once more when the job ends: the Alarm reports both (`settle`), from state.json, which keeps the end of the
 * last manual backup, so an end the Alarm could not record is recorded by the next one.
 */
export class OpRunStore {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql
      .exec(`CREATE TABLE IF NOT EXISTS op_runs(run_id TEXT PRIMARY KEY,input TEXT NOT NULL,op TEXT NOT NULL,day TEXT NOT NULL,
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
  private known(request: RunOpInput, key: string, now: number): OpRun | null {
    const row = this.row(request.runId);
    if (!row) return null;
    if (row.input === key) return this.view(row);
    return answer({
      runId: request.runId,
      op: request.op,
      state: 'refused',
      code: 'run_id_reused',
      startedAt: now,
      finishedAt: now,
    });
  }
  private refusal(request: RunOpInput, configured: boolean, backup: BackupNowState | null, now: number): string | null {
    if (!OPERATIONS.includes(request.op)) return 'unknown_op';
    const startedToday = this.count(`op=? AND day=? AND ${STARTED}`, request.op, day(now));
    const open = this.count('outcome IS NULL') > 0;
    return backupNowRefusal(request, { configured, startedToday, open }, backup, now);
  }
  /**
   * runOp: the recorded run of this run_id, or a new run that is refused or started. Throws invalid_input; unavailable
   * when the ledger holds as many runs of the new one's kind (started or refused) as it may; and the host's errors
   * (state.json not answering, the Alarm not armed), before anything is recorded.
   */
  async run(input: unknown, now: number, host: BackupNowHost): Promise<OpRun> {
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
      this.storage.sql.exec(
        'DELETE FROM op_runs WHERE finished_at IS NOT NULL AND started_at<?',
        now - RUN_RETENTION_MS,
      );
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
  read(runId: string): OpRun | null {
    const row = this.row(runId);
    return row ? this.view(row) : null;
  }
  /** The queued backup_now run whose job the Alarm starts next, or null. */
  queued(): string | null {
    return (
      this.storage.sql
        .exec<{ run_id: string }>(
          'SELECT run_id FROM op_runs WHERE outcome IS NULL AND job=0 ORDER BY started_at LIMIT 1',
        )
        .toArray()[0]?.run_id ?? null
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
      else if (report.manual_job === row.run_id)
        this.storage.sql.exec('UPDATE op_runs SET job=1 WHERE run_id=? AND job=0', row.run_id);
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
    this.storage.sql.exec(
      "UPDATE op_runs SET outcome='failed',code=?,finished_at=? WHERE run_id=? AND outcome IS NULL",
      code,
      now,
      runId,
    );
  }
  private view(row: Row): OpRun {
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

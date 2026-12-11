/**
 * ops.catalog.v1 for mailsort (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the run ledger of the
 * operations Home starts and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The ledger, the strict
 * input reading and the refusal order every app shares are @ziyixi/ops-kit's; this module holds mailsort's operations.
 * Kept free of `cloudflare:workers` so Node tests import it directly.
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
import {
  backupNowRefusal as sharedBackupNowRefusal,
  OpLedger,
  viaRefusal,
  type OperationFacts,
  type OpRun,
  type RunEnd,
  type RunOpInput,
} from '@ziyixi/ops-kit';
import type { Store } from './store.ts';

export {
  InvalidInput,
  isCatalogCode,
  LedgerFull,
  MAX_REFUSED,
  MAX_RUNS,
  parseRunId,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type OperationFacts,
  type RunEnd,
} from '@ziyixi/ops-kit';

/** A mailsort mode (env.ts ModeName), named here so the ledger needs none of the pipeline's modules. */
type ModeName = 'off' | 'shadow' | 'live';

/**
 * The operations MailsortState runs over ops.catalog.v1, as mailsort/app.toml `[[operations]]` declares them
 * (test/op-runs.test.ts compares the two); any other op is refused with `unknown_op`.
 */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  mode_off: { tier: 'T2', undo: 'manual', target: null, untilMaxHours: null, perUtcDay: null, via: null },
  mode_live: { tier: 'T2', undo: 'manual', target: null, untilMaxHours: null, perUtcDay: null, via: ['owner_home'] },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);
/** The owner's mode each mode operation sets. */
export const MODE_OPERATIONS: Readonly<Record<string, ModeName>> = { mode_off: 'off', mode_live: 'live' };

/**
 * Pure: why a mode operation may not start now (a refusal code), or null. `ceiling` is the deployment's MAILSORT_MODE.
 * The caller first: an operation that names its callers (mode_live: `owner_home` only) refuses any other.
 */
export function modeRefusal(
  input: Pick<RunOpInput, 'op' | 'target' | 'until' | 'via'>,
  ceiling: ModeName,
): string | null {
  const facts: OperationFacts | undefined = (OPERATION_TABLE as Readonly<Record<string, OperationFacts>>)[input.op];
  const caller = viaRefusal(facts, input.via);
  if (caller !== null) return caller;
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (MODE_OPERATIONS[input.op] === 'live' && ceiling !== 'live') return 'mode_limited';
  return null;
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

/**
 * The run ledger in MailsortState's SQLite (`op_runs`, store.ts), @ziyixi/ops-kit's OpLedger over mailsort's three
 * operations. A job end that names no catalog code is recorded as `backup_failed`.
 */
export class OpRunStore {
  private readonly ledger: OpLedger;

  constructor(store: Store, transact: <T>(fn: () => T) => T, host: BackupNowHost) {
    const mode = (name: ModeName) => ({
      refusal: (request: RunOpInput) => modeRefusal(request, host.ceiling()),
      // The owner's mode, as UpdateSettings writes it; a run that finds it already set changes nothing.
      start: (_request: RunOpInput, now: number) => ({ changed: host.setMode(name, now) ? 1 : 0 }),
    });
    this.ledger = new OpLedger({
      sql: store,
      transact,
      failureCode: 'backup_failed',
      hosts: {
        backup_now: {
          refusal: (request, startedToday, now) => backupNowRefusal(request, host.facts(now), startedToday, now),
          start: (request, now) => {
            host.start(request.runId, now);
            return undefined;
          },
          // The job is gone without its end recorded: a restore of the backup this run was making (whose own ledger
          // read it as running), a binding that went away, or a bug.
          progress: (runId) => {
            const state = host.progress(runId);
            return state === null ? { state: 'failed', code: host.lost() } : { state };
          },
        },
        mode_off: mode('off'),
        mode_live: mode('live'),
      },
    });
  }

  /** runOp: see OpLedger.run. Throws InvalidInput, or LedgerFull when the ledger holds as many runs of the new one's
   * kind as it may. */
  run(input: unknown, now: number): OpRun {
    return this.ledger.run(input, now);
  }

  /** getOpRun: the run's current state, or null when this store has none (never started, or pruned). */
  read(runId: string, now: number): OpRun | null {
    return this.ledger.read(runId, now);
  }

  /** The backup's report of a backup_now job's end, in the transaction that stores it; only the first one is recorded. */
  finish(end: RunEnd, now: number): void {
    this.ledger.finish(end, now);
  }
}

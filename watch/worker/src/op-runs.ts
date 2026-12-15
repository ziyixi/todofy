/**
 * ops.catalog.v1 for Watch (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the run ledger of the operations
 * Home starts and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The ledger, the strict input reading,
 * the refusal order and the pause rows every app shares are @ziyixi/ops-kit's; this module holds Watch's operations.
 * Kept free of `cloudflare:workers` so Node tests import it directly.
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
import {
  activePause as sharedActivePause,
  applyPause,
  backupNowFactsRefusal,
  jobOpHost,
  OpLedger,
  pauseRefusal as sharedPauseRefusal,
  untilEffect,
  type BackupNowFacts,
  type JobHost,
  type OperationFacts,
  type PauseMeta,
  type RunOpInput,
} from '@ziyixi/ops-kit';
import type { Store } from './store.ts';

export {
  InvalidInput,
  LedgerFull,
  MAX_REFUSED,
  parseRunId,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type BackupNowFacts,
  type OperationFacts,
  type RunEnd,
} from '@ziyixi/ops-kit';

/**
 * The operations WatchState runs over ops.catalog.v1, as watch/app.toml `[[operations]]` declares them
 * (test/op-runs.test.ts compares the two); any other op is refused with `unknown_op`.
 */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  pause_checks: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 24, perUtcDay: null, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
export const OPERATIONS: readonly string[] = Object.keys(OPERATION_TABLE);

/** Pure: why backup_now may not start now (a refusal code), or null, from backup.ts `manualFacts` (`empty`: nothing a
 * backup keeps, backup.ts storeIsEmpty). `startedToday` counts this UTC day's runs of it that were not refused. */
export const backupNowRefusal = backupNowFactsRefusal(OPERATION_TABLE.backup_now.perUtcDay);

/** Pure: why a pause_checks run may not start now (a refusal code), or null. An until at or before `now` ends the pause. */
export function pauseRefusal(input: Pick<RunOpInput, 'target' | 'until'>, now: number): string | null {
  return sharedPauseRefusal(input, OPERATION_TABLE.pause_checks.untilMaxHours, now);
}

/** pause_checks' meta rows: the run that set the pause, its end and when the pause began (epoch ms). */
export const PAUSE_KEYS = {
  run: 'checks_paused_run',
  until: 'checks_paused_until',
  since: 'checks_paused_since',
} as const;
/** pause_checks' pause in force at `now`: its end and when it began (a run that replaces it keeps that), or null. */
export function activePause(store: Pick<Store, 'getMeta'>, now: number): { until: number; since: number } | null {
  return sharedActivePause(store, PAUSE_KEYS, now);
}
/** pause_checks' and the guard's rows in WatchState's `meta` table (ops-status.ts). */
export function pauseMeta(store: Store): PauseMeta {
  return {
    getMeta: (key) => store.getMeta(key),
    setMeta: (key, value) => {
      store.setMeta(key, value);
    },
    deleteMeta: (...keys) => {
      store.run(`DELETE FROM meta WHERE key IN (${keys.map(() => '?').join(', ')})`, ...keys);
    },
  };
}

/**
 * WatchState's side of backup_now (state.ts, over backup.ts): its facts, its manual job (queued, inside the ledger's
 * transaction once every check passed; dropped while queued without the bucket) and why a run without an end and
 * without a job ended (`run_lost`, or `backup_unconfigured` without the bucket).
 */
export interface BackupNowHost extends JobHost<BackupNowFacts> {
  lost(): string;
}

/**
 * The run ledger in WatchState's SQLite (`op_runs`, store.ts), @ziyixi/ops-kit's OpLedger over Watch's two operations:
 * `run` (runOp; throws InvalidInput, or LedgerFull when the ledger holds as many runs of the new one's kind as it may),
 * `read` (getOpRun; null when this store has none) and `finish` (the backup's report of a backup_now job's end, in the
 * transaction that stores it). A job end that names no catalog code is recorded as `backup_failed`.
 */
export class OpRunStore extends OpLedger {
  constructor(store: Store, transact: <T>(fn: () => T) => T, host: BackupNowHost) {
    const meta = pauseMeta(store);
    super({
      sql: store,
      transact,
      failureCode: 'backup_failed',
      hosts: {
        backup_now: jobOpHost(host, backupNowRefusal),
        // A pause run ends as it starts, with the pause it set or ended; its effect is its until.
        pause_checks: {
          refusal: (request, _startedToday, now) => pauseRefusal(request, now),
          start: (request, now) => applyPause(meta, PAUSE_KEYS, request.runId, Date.parse(request.until ?? ''), now),
          effectUntil: untilEffect,
        },
      },
    });
  }
}

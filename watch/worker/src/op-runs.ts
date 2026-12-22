/**
 * ops.catalog.v1 for Watch (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the operations Home starts and
 * reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The object's `backupHost` (state.ts) runs them and
 * keeps the ledger of their runs in its SQLite (`op_runs`), which the daily backup holds like every table: codes,
 * timestamps, counts and the run's own identifiers only, never a watch, a URL or page text.
 * Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * `backup_now` (no target, no until) is the daily backup's job for this run, marked manual. While a job copies the store
 * (seconds; a minute or two when every page text and picture is copied for the first time) the scheduler waits (no
 * check, delivery to Tasks or cleanup) and so does every write, the owner's and WatchApi's (BACKUP_RUNNING).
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
  type OperationFacts,
  type OpHost,
  type PauseMeta,
  pauseRefusal as sharedPauseRefusal,
  type RunOpInput,
  untilEffect,
} from '@ziyixi/ops-kit';
import type { Store } from './store.ts';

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

/** What runs pause_checks: a run ends as it starts, with the pause it set or ended; its effect is its until. */
export function pauseHosts(store: Store): Record<string, OpHost> {
  const meta = pauseMeta(store);
  return {
    pause_checks: {
      refusal: (request, _startedToday, now) => pauseRefusal(request, now),
      start: (request, now) => applyPause(meta, PAUSE_KEYS, request.runId, Date.parse(request.until ?? ''), now),
      effectUntil: untilEffect,
    },
  };
}

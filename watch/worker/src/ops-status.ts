/**
 * ops-v1 for the watch app (../../docs/design.md §7, contracts/ops-v1, proto/ops/v1/ops.proto): status() (the operation
 * runs of ops.catalog.v1 are op-runs.ts), built only from WatchState's own SQLite, with counts and codes only: never a
 * watch's name, URL, page text or a diff (the contract's content rule; the owner decision of 2026-10-01). The answer is
 * a generated message written by the wire codec (`toWire`), which checks the contract's rules before a byte leaves.
 *
 * Rows read by status() (SQLite rows are a budget: docs/design.md §8): the watches (at most 50), the new changes
 * through `changes_state` up to NEW_CHANGES_COUNTED, a few meta rows.
 */
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { causeMetrics, statusSignal as signal, statusTime, writeStatus, type SignalFacts } from '@ziyixi/ops-kit';
import { drillOps, type DrillRecord } from '@ziyixi/backup-kit';
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { activePause } from './op-runs.ts';
import { publicHost, type Env } from './env.ts';
import { utcDay } from './etiquette.ts';
import { ALARM_IDLE_MS, HOUR } from './limits.ts';
import type { Store } from './store.ts';
import { SIGNALS } from './signals.ts';

/**
 * What every status names: ops.catalog.v1 operation runs (op-runs.ts, ops.ts). A fact of this version, so a status the
 * store could not answer names it too.
 */
export const WATCH_CAPABILITIES = ['op_catalog'] as const;
/** status() counts new changes up to this many (the count reads one index row each). */
export const NEW_CHANGES_COUNTED = 1000;
/**
 * The most SQLite rows one status() reads at the bounds (50 watches, NEW_CHANGES_COUNTED new changes;
 * test/runtime/ops.test.ts measured 1,052). Each counted row is one index row read. The dashboard calls it every 30
 * minutes: 48 a day, at most 52,800 rows (1.1 % of the account's 5,000,000; docs/design.md §8).
 */
export const STATUS_ROWS_MAX = 1100;
/** No alarm pass for this long (twice the idle interval) raises `scheduler_stale`. */
export const SCHEDULER_STALE_MS = 2 * ALARM_IDLE_MS;

// The owner UI's URL (@ziyixi/ops-kit status.ts), under the name this app's tests import.
export { uiUrl } from '@ziyixi/ops-kit';

// ---- status ---------------------------------------------------------------------------------------------------------

interface WatchCounts {
  active: number;
  paused: number;
  broken: number;
  failing: number;
  brokenSince: number | null;
  /** When the newest check of a broken watch began; null when none is known. */
  lastFailure: number | null;
  /** Why the last check of each broken watch failed: how many watches by failure code. */
  causes: Map<string, number>;
}

function watchCounts(store: Store): WatchCounts {
  const out: WatchCounts = {
    active: 0,
    paused: 0,
    broken: 0,
    failing: 0,
    brokenSince: null,
    lastFailure: null,
    causes: new Map(),
  };
  for (const row of store.all<{
    state: string;
    failures: number;
    failure_start: number | null;
    last_failure: string | null;
    last_check_at: number | null;
  }>(`SELECT state, failures, failure_start, last_failure, last_check_at FROM watches`)) {
    if (row.state === 'active') out.active++;
    else if (row.state === 'paused') out.paused++;
    else if (row.state === 'broken') {
      out.broken++;
      if (row.last_check_at !== null) out.lastFailure = Math.max(out.lastFailure ?? 0, row.last_check_at);
      if (row.last_failure !== null) out.causes.set(row.last_failure, (out.causes.get(row.last_failure) ?? 0) + 1);
      if (row.failure_start !== null)
        out.brokenSince = Math.min(out.brokenSince ?? row.failure_start, row.failure_start);
    }
    // A watch whose last check failed and that is still checked (BROKEN included; an owner's pause is not failing).
    if (row.failures > 0 && row.state !== 'paused') out.failing++;
  }
  return out;
}

/** The signals of the store's own state: broken watches, a stale scheduler, a pause. */
function stateSignals(store: Store, now: number, watches: WatchCounts): SignalFacts<keyof typeof SIGNALS>[] {
  const lastAlarm = Number(store.getMeta('last_alarm_at') ?? '');
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  if (watches.broken > 0)
    signals.push(
      signal(
        'watches_broken',
        {
          count: watches.broken,
          ...causeMetrics(watches.causes),
          ...(watches.lastFailure === null ? {} : { last_failure_ms: watches.lastFailure }),
        },
        watches.brokenSince ?? undefined,
      ),
    );
  // The scheduler: no pass for twice the idle interval while there is something to check. status() arms a missing
  // alarm itself (state.ts), so this stays up only while passes fail or never run.
  const ranAt = Number.isFinite(lastAlarm) && lastAlarm > 0 ? lastAlarm : null;
  if (watches.active + watches.broken > 0 && (ranAt === null || now - ranAt > SCHEDULER_STALE_MS)) {
    // `hours` since the last pass; none when no pass ever ran.
    signals.push(
      signal('scheduler_stale', ranAt === null ? {} : { hours: Math.floor((now - ranAt) / HOUR) }, ranAt ?? undefined),
    );
  }
  // pause_checks (op-runs.ts; contracts/ops-v1 IMPLEMENTATION.md §1): its end as seconds left, since when it began.
  const pause = activePause(store, now);
  if (pause !== null)
    signals.push(signal('op_paused', { seconds_left: Math.ceil((pause.until - now) / 1000) }, pause.since));
  return signals;
}

export function watchStatus(
  store: Store,
  env: Pick<Env, 'PUBLIC_HOST'>,
  now: number,
  { backup: backups, drill }: { readonly backup: StoreReport; readonly drill: DrillRecord | null },
): wire.OpsStatus {
  return writeStatus(
    {
      app: 'watch',
      cards: SIGNALS,
      now,
      host: publicHost(env),
      capabilities: WATCH_CAPABILITIES,
      knownModes: { maintenance: false },
    },
    () => {
      const watches = watchCounts(store);
      const newChanges =
        store.one<{ n: number }>(
          `SELECT count(*) AS n FROM (SELECT 1 FROM changes WHERE state = 'confirmed' LIMIT ?)`,
          NEW_CHANGES_COUNTED,
        )?.n ?? 0;
      const ledger = store.ledger(utcDay(now));
      // The backup and its second copy (@ziyixi/backup-kit store.ts): maintenance_mode while the store waits for a
      // restore and backup_stale, backup_failed, second_copy_failed and second_copy_stale, and
      // their counters.
      const backup = storeReport(backups, now);
      const lastBackup = backups.backup?.last_backup_at;
      // Its monthly restore drill (restore.ts; @ziyixi/backup-kit drill.ts): restore_drill_failed and
      // restore_drill_stale, restore_drill_age_hours once one passed.
      const drills = drillOps(drill, now);
      const counters = {
        watches_active: watches.active,
        watches_paused: watches.paused,
        watches_broken: watches.broken,
        watches_failing: watches.failing,
        changes_new: newChanges,
        fetches_today: ledger.fetches,
        ...backup.counters,
        ...drills.counters,
      };
      return {
        modes: { maintenance: backups.restoring },
        signals: [...stateSignals(store, now, watches), ...backup.signals, ...drills.signals],
        counters,
        lastBackupAt: lastBackup ? statusTime(lastBackup) : null,
        jobs: backup.jobs ?? [],
      };
    },
  );
}

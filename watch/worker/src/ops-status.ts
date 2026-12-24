/**
 * ops-v1 for the watch app (../../docs/design.md §7, contracts/ops-v1, proto/ops/v1/ops.proto): status() and
 * setGuard() (the operation runs of ops.catalog.v1 are op-runs.ts), built only from WatchState's own SQLite, with
 * counts and codes only: never a watch's name, URL, page text or a diff (the contract's content rule; the owner
 * decision of 2026-10-01).
 *
 * Every answer is a generated message written by the wire codec (`toWire`), which checks the contract's rules before a
 * byte leaves; setGuard's input is read strictly with the same rules. The one rule the IDL cannot hold is here: a
 * shed's `until` within 36 hours of this clock (OPS_LIMITS.guardMaxAheadSeconds).
 *
 * The guard (the dashboard's 80 % rule) stretches the background work while it lasts: a scheduled check waits until
 * the watch's last check is a day old (SHED_CHECK_SPACING_MS), and the daily sweep of every watch's bounds waits for
 * the guard to end. An owner's "check now", a pending change's confirmation fetch, previews and the owner API are never
 * deferred.
 *
 * Rows read by status() (SQLite rows are a budget: docs/design.md §8): the watches (at most 50), the new changes
 * through `changes_state` up to NEW_CHANGES_COUNTED, a few meta rows.
 */
import { GuardLevel, type GuardState } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import {
  guardAnswer,
  guardInForce,
  setGuardRows,
  statusSignal as signal,
  statusTime,
  writeStatus,
  type GuardOutcome,
  type SignalFacts,
  type ShedRules,
} from '@ziyixi/ops-kit';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import { drillOps, type DrillRecord } from '@ziyixi/backup-kit';
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { activePause, pauseMeta } from './op-runs.ts';
import { publicHost, type Env } from './env.ts';
import { utcDay } from './etiquette.ts';
import { ALARM_IDLE_MS, DAY, HOUR } from './limits.ts';
import type { Store } from './store.ts';
import { SIGNALS } from './signals.ts';

/**
 * What every status names: the guard, and ops.catalog.v1 operation runs (op-runs.ts, ops.ts). Facts of this version,
 * so a status the store could not answer names them too.
 */
export const WATCH_CAPABILITIES = ['guard', 'op_catalog'] as const;
/** The jobs a shed defers (GuardState.deferred). */
export const DEFERRED_JOBS = ['scheduled_checks', 'daily_sweep'] as const;
/** While shed, a watch is checked on its schedule only once its last check is this old. */
export const SHED_CHECK_SPACING_MS = DAY;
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

// The ops-v1 timestamp, the owner UI's URL and the shed in force (@ziyixi/ops-kit status.ts), under the names this
// app's tests and scheduler.ts import.
export { activeShed, statusTime as iso, uiUrl, type GuardOutcome, type Shed } from '@ziyixi/ops-kit';

// ---- the guard ------------------------------------------------------------------------------------------------------

/** The guard's shed support: the jobs it defers and its `until` within 36 hours of this clock (OPS_LIMITS). */
const SHED: ShedRules = { deferred: DEFERRED_JOBS, maxAheadSeconds: OPS_LIMITS.guardMaxAheadSeconds };

function guardMessage(store: Store, now: number): GuardState {
  return guardInForce(store, now, SHED);
}

export function guardState(store: Store, now: number): wire.GuardState {
  return guardAnswer(store, now, SHED);
}

/** setGuard: the contract's rules, then `until` in (now, now + 36 h]; the same shed as stored keeps its set_at. */
export function setGuard(store: Store, input: unknown, now: number): GuardOutcome {
  return setGuardRows(pauseMeta(store), input, now, SHED);
}

// ---- status ---------------------------------------------------------------------------------------------------------

interface WatchCounts {
  active: number;
  paused: number;
  broken: number;
  failing: number;
  brokenSince: number | null;
  /** Why the last check of each broken watch failed: how many watches by failure code. */
  causes: Map<string, number>;
}

/** How many of a signal's numbers say why: the contract allows 12, and the count is one. */
const CAUSES_SHOWN = 11;

/** `watches_broken`'s numbers: how many watches, and how many for each reason, never which ones. */
function brokenMetrics({ broken, causes }: WatchCounts): Record<string, number> {
  const shown = [...causes].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, CAUSES_SHOWN);
  return { count: broken, ...Object.fromEntries(shown.map(([code, count]) => [`cause_${code.toLowerCase()}`, count])) };
}

function watchCounts(store: Store): WatchCounts {
  const out: WatchCounts = { active: 0, paused: 0, broken: 0, failing: 0, brokenSince: null, causes: new Map() };
  for (const row of store.all<{
    state: string;
    failures: number;
    failure_start: number | null;
    last_failure: string | null;
  }>(`SELECT state, failures, failure_start, last_failure FROM watches`)) {
    if (row.state === 'active') out.active++;
    else if (row.state === 'paused') out.paused++;
    else if (row.state === 'broken') {
      out.broken++;
      if (row.last_failure !== null) out.causes.set(row.last_failure, (out.causes.get(row.last_failure) ?? 0) + 1);
      if (row.failure_start !== null)
        out.brokenSince = Math.min(out.brokenSince ?? row.failure_start, row.failure_start);
    }
    // A watch whose last check failed and that is still checked (BROKEN included; an owner's pause is not failing).
    if (row.failures > 0 && row.state !== 'paused') out.failing++;
  }
  return out;
}

/** The signals of the store's own state: broken watches, a stale scheduler, a shed guard, a pause. */
function stateSignals(
  store: Store,
  now: number,
  watches: WatchCounts,
  guard: GuardState,
): SignalFacts<keyof typeof SIGNALS>[] {
  const lastAlarm = Number(store.getMeta('last_alarm_at') ?? '');
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  if (watches.broken > 0)
    signals.push(signal('watches_broken', brokenMetrics(watches), watches.brokenSince ?? undefined));
  // The scheduler: no pass for twice the idle interval while there is something to check. status() arms a missing
  // alarm itself (state.ts), so this stays up only while passes fail or never run.
  const ranAt = Number.isFinite(lastAlarm) && lastAlarm > 0 ? lastAlarm : null;
  if (watches.active + watches.broken > 0 && (ranAt === null || now - ranAt > SCHEDULER_STALE_MS)) {
    // `hours` since the last pass; none when no pass ever ran.
    signals.push(
      signal('scheduler_stale', ranAt === null ? {} : { hours: Math.floor((now - ranAt) / HOUR) }, ranAt ?? undefined),
    );
  }
  if (guard.level === GuardLevel.SHED && guard.until !== undefined) {
    signals.push(
      signal('guard_shed', {
        seconds_left: Math.max(0, Math.round((Date.parse(guard.until) - now) / 1000)),
      }),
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
      const guard = guardMessage(store, now);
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
        guard,
        signals: [...stateSignals(store, now, watches, guard), ...backup.signals, ...drills.signals],
        counters,
        lastBackupAt: lastBackup ? statusTime(lastBackup) : null,
        jobs: backup.jobs ?? [],
      };
    },
  );
}

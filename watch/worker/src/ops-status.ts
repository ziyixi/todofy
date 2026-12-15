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
 * the guard to end. An owner's "check now", a pending change's confirmation fetch, previews, the owner API and the
 * notifications to Tasks are never deferred.
 *
 * Rows read by status() (SQLite rows are a budget: docs/design.md §8): the watches (at most 50), the new changes
 * through `changes_state` up to NEW_CHANGES_COUNTED, the undelivered events through `notifications_pending` (at most
 * NOTIFICATIONS_MAX), the sink's open rows, those ended badly in a week and those created today (each through an index), a
 * few meta rows.
 */
import { GuardLevel, Severity, type GuardState, type Signal } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import {
  guardAnswer,
  guardInForce,
  setGuardRows,
  statusSignal as signal,
  writeStatus,
  type GuardOutcome,
  type ShedRules,
} from '@ziyixi/ops-kit';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import type { CopyFacts } from '@ziyixi/backup-copy';
import { drillOps, type DrillRecord } from '@ziyixi/backup-kit';
import { backupFacts, backupOps } from './backup.ts';
import { activePause, pauseMeta } from './op-runs.ts';
import { secondCopyOps } from './second-copy.ts';
import { publicHost, type Env } from './env.ts';
import { utcDay } from './etiquette.ts';
import { ALARM_IDLE_MS, DAY, HOUR } from './limits.ts';
import type { Store } from './store.ts';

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
 * The most SQLite rows one status() reads at the bounds (50 watches, NEW_CHANGES_COUNTED new changes, NOTIFICATIONS_MAX
 * undelivered events, a week of open and failed sink rows; test/runtime/ops.test.ts measured 1,709). Each counted
 * row is one index row read. The dashboard calls it every 30 minutes: 48 a day, at most 84,000 rows (1.7 % of the
 * account's 5,000,000), about 3,000 on a normal day (docs/design.md §8).
 */
export const STATUS_ROWS_MAX = 1750;
/** No alarm pass for this long (twice the idle interval) raises `scheduler_stale`. */
export const SCHEDULER_STALE_MS = 2 * ALARM_IDLE_MS;
/** `notify_unsettled`: a task still not created this long after it was frozen, or one given up or refused this recently. */
export const INTENT_UNSETTLED_MS = DAY;
export const INTENT_FAILED_WINDOW_MS = 7 * DAY;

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
}

function watchCounts(store: Store): WatchCounts {
  const out: WatchCounts = { active: 0, paused: 0, broken: 0, failing: 0, brokenSince: null };
  for (const row of store.all<{ state: string; failures: number; failure_start: number | null }>(
    `SELECT state, failures, failure_start FROM watches`,
  )) {
    if (row.state === 'active') out.active++;
    else if (row.state === 'paused') out.paused++;
    else if (row.state === 'broken') {
      out.broken++;
      if (row.failure_start !== null)
        out.brokenSince = Math.min(out.brokenSince ?? row.failure_start, row.failure_start);
    }
    // A watch whose last check failed and that is still checked (BROKEN included; an owner's pause is not failing).
    if (row.failures > 0 && row.state !== 'paused') out.failing++;
  }
  return out;
}

/**
 * The outbox's task requests: the open ones, those open past INTENT_UNSETTLED_MS (and since when), those that ended
 * badly in the window, and those created this UTC day.
 */
function intentFacts(store: Store, now: number) {
  // Three indexed reads: the sink's open rows (through intents_state), those that ended badly in the window
  // (intents_settled) and those created today (intents_recorded).
  const intents = store.one<{ unsettled: number; stuck: number | null; stuck_since: number | null }>(
    `SELECT
       count(*) AS unsettled,
       sum(created_at <= ?) AS stuck,
       min(CASE WHEN created_at <= ? THEN created_at END) AS stuck_since
     FROM intents WHERE state = 'open'`,
    now - INTENT_UNSETTLED_MS,
    now - INTENT_UNSETTLED_MS,
  );
  const failed =
    store.one<{ n: number }>(
      `SELECT count(*) AS n FROM intents WHERE state IN ('refused', 'expired') AND updated_at >= ?`,
      now - INTENT_FAILED_WINDOW_MS,
    )?.n ?? 0;
  const sentToday =
    store.one<{ n: number }>(`SELECT count(*) AS n FROM intents WHERE recorded_at >= ?`, Math.floor(now / DAY) * DAY)
      ?.n ?? 0;
  return {
    open: intents?.unsettled ?? 0,
    stuck: intents?.stuck ?? 0,
    stuckSince: intents?.stuck_since ?? undefined,
    failed,
    sentToday,
  };
}

/** The signals of the store's own state: broken watches, a stale scheduler, unsettled tasks, a shed guard, a pause. */
function stateSignals(
  store: Store,
  now: number,
  watches: WatchCounts,
  intents: ReturnType<typeof intentFacts>,
  guard: GuardState,
): Signal[] {
  const lastAlarm = Number(store.getMeta('last_alarm_at') ?? '');
  const signals: Signal[] = [];
  if (watches.broken > 0)
    signals.push(
      signal('watches_broken', Severity.WARNING, { count: watches.broken }, watches.brokenSince ?? undefined),
    );
  // The scheduler: no pass for twice the idle interval while there is something to check. status() arms a missing
  // alarm itself (state.ts), so this stays up only while passes fail or never run.
  const ranAt = Number.isFinite(lastAlarm) && lastAlarm > 0 ? lastAlarm : null;
  if (watches.active + watches.broken > 0 && (ranAt === null || now - ranAt > SCHEDULER_STALE_MS)) {
    // `hours` since the last pass; none when no pass ever ran.
    signals.push(
      signal(
        'scheduler_stale',
        Severity.WARNING,
        ranAt === null ? {} : { hours: Math.floor((now - ranAt) / HOUR) },
        ranAt ?? undefined,
      ),
    );
  }
  if (intents.stuck + intents.failed > 0)
    signals.push(
      signal('notify_unsettled', Severity.WARNING, { open: intents.stuck, failed: intents.failed }, intents.stuckSince),
    );
  if (guard.level === GuardLevel.SHED && guard.until !== undefined) {
    signals.push(
      signal('guard_shed', Severity.INFO, {
        seconds_left: Math.max(0, Math.round((Date.parse(guard.until) - now) / 1000)),
      }),
    );
  }
  // pause_checks (op-runs.ts; contracts/ops-v1 IMPLEMENTATION.md §1): its end as seconds left, since when it began.
  const pause = activePause(store, now);
  if (pause !== null)
    signals.push(
      signal('op_paused', Severity.INFO, { seconds_left: Math.ceil((pause.until - now) / 1000) }, pause.since),
    );
  return signals;
}

export function watchStatus(
  store: Store,
  env: Pick<Env, 'PUBLIC_HOST'> & { readonly TASKS?: unknown; readonly BACKUPS?: unknown },
  now: number,
  copy: CopyFacts | null = null,
  drill: DrillRecord | null = null,
): wire.OpsStatus {
  return writeStatus(
    {
      app: 'watch',
      now,
      host: publicHost(env),
      capabilities: WATCH_CAPABILITIES,
      knownModes: { maintenance: false, notifications: env.TASKS !== undefined },
    },
    () => {
      const guard = guardMessage(store, now);
      const watches = watchCounts(store);
      const newChanges =
        store.one<{ n: number }>(
          `SELECT count(*) AS n FROM (SELECT 1 FROM changes WHERE state = 'confirmed' LIMIT ?)`,
          NEW_CHANGES_COUNTED,
        )?.n ?? 0;
      const pending =
        store.one<{ n: number }>(`SELECT count(*) AS n FROM notifications WHERE delivered_at IS NULL`)?.n ?? 0;
      const intents = intentFacts(store, now);
      const ledger = store.ledger(utcDay(now));
      const signals = stateSignals(store, now, watches, intents, guard);
      // The daily backup (backup.ts): backup_stale (critical) and backup_failed (warning), its age as a counter.
      const backup = backupOps(env.BACKUPS === undefined ? null : backupFacts(store), now);
      for (const item of backup.signals) signals.push(signal(item.code, item.severity, item.metrics));
      // Its second copy (second-copy.ts): second_copy_failed and second_copy_stale (warnings), two counters.
      const copies = secondCopyOps(copy, now);
      for (const item of copies.signals) signals.push(signal(item.code, item.severity, item.metrics));
      // Its monthly restore drill (restore.ts; @ziyixi/backup-kit drill.ts): restore_drill_failed and
      // restore_drill_stale (warnings), restore_drill_age_hours once one passed.
      const drills = drillOps(drill, now, { warning: Severity.WARNING });
      for (const item of drills.signals) signals.push(signal(item.code, item.severity, item.metrics));

      const counters = {
        watches_active: watches.active,
        watches_paused: watches.paused,
        watches_broken: watches.broken,
        watches_failing: watches.failing,
        changes_new: newChanges,
        fetches_today: ledger.fetches,
        notifications_pending: pending,
        // Frozen, its task not created yet.
        intents_open: intents.open,
        // Created in Tasks this UTC day (INTENTS_PER_DAY's count).
        intents_sent_today: intents.sentToday,
        ...backup.counters,
        ...copies.counters,
        ...drills.counters,
      };
      return {
        modes: { maintenance: false, notifications: env.TASKS !== undefined },
        guard,
        signals,
        counters,
        lastBackupAt: backup.lastBackupAt,
      };
    },
  );
}

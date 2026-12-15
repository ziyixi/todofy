/**
 * What every app's operation table holds and the refusals the apps share, in the order every app checks them. The app
 * keeps its own table (it mirrors the app's app.toml `[[operations]]`, docs/service-catalog.md "Operations") and its
 * own reasons; these are the parts that read the same everywhere.
 */
import type { RunOpInput, Via } from './wire.ts';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * What an app's code holds of an operation, as its app.toml `[[operations]]` declares it: its tier and undo kind, its
 * target kind and the longest until it takes (null: it refuses one), its own runs per UTC day and who may ask (null:
 * anyone).
 */
export interface OperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly target: string | null;
  readonly untilMaxHours: number | null;
  readonly perUtcDay: number | null;
  readonly via: readonly Via[] | null;
}

/** A started run is kept this long after it started, its end settled first; within it a repeated run_id answers it. */
export const RUN_RETENTION_MS = 30 * DAY_MS;
/** A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window. */
export const REFUSED_RETENTION_MS = DAY_MS;
/**
 * Safety bounds on the ledger within those windows, far above Home's use: one for started runs and one for refused
 * runs, so a burst of refusals never blocks a run that may start.
 */
export const MAX_RUNS = 1000;
export const MAX_REFUSED = 1000;
/**
 * backup_now is refused with `recent_backup` when a complete backup finished less than this long ago: shorter than the
 * 24 hours between two daily backups, so a day whose scheduled backup failed or did not run can always have one, and
 * it spares a second pause for a copy of a backup made earlier the same day. The same window in every app.
 */
export const RECENT_BACKUP_MS = 20 * HOUR_MS;

/** `owner_home_only` when the operation names its callers and `via` is not one of them, else null. */
export function viaRefusal(facts: Pick<OperationFacts, 'via'> | undefined, via: string): string | null {
  const allowed: readonly string[] | null = facts?.via ?? null;
  return allowed !== null && !allowed.includes(via) ? 'owner_home_only' : null;
}

/** What a backup_now decision reads, at the moment of the decision. */
export interface BackupNowCheck {
  /** The app's own reason it cannot start (no bucket, an empty store, maintenance...), checked first; or null. */
  readonly blocked: string | null;
  /** This UTC day's runs of backup_now that were not refused. */
  readonly startedToday: number;
  /** The operation's daily cap (its `perUtcDay`). */
  readonly perUtcDay: number;
  /** A backup job runs, a manual one waits for its first step, or the scheduled one is due. */
  readonly active: boolean;
  /** When the newest complete backup finished (ms), or null before one. */
  readonly lastComplete: number | null;
}
/**
 * Pure: why backup_now may not start now, in the order every app answers: `invalid_argument` (it takes no target and
 * no until), the app's own reason, `daily_cap`, `busy`, `recent_backup`; or null.
 */
export function backupNowRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  check: BackupNowCheck,
  now: number,
): string | null {
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (check.blocked !== null) return check.blocked;
  if (check.startedToday >= check.perUtcDay) return 'daily_cap';
  if (check.active) return 'busy';
  if (check.lastComplete !== null && now - check.lastComplete < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/**
 * Pure: why a pause run may not start now: `invalid_argument` without an until or with a target, `until_too_far` past
 * `untilMaxHours`; or null. An until at or before `now` ends the pause in force.
 */
export function pauseRefusal(
  input: Pick<RunOpInput, 'target' | 'until'>,
  untilMaxHours: number,
  now: number,
): string | null {
  if (input.target !== undefined || input.until === undefined) return 'invalid_argument';
  if (Date.parse(input.until) > now + untilMaxHours * HOUR_MS) return 'until_too_far';
  return null;
}

/**
 * A succeeded run's effect end: the until of its input when it lies after the run started, else null (a run that ended
 * a pause). A later run that replaced or ended the pause leaves this as the run set it.
 */
export function untilEffect(run: { readonly input: string; readonly startedAt: number }): number | null {
  const until = (JSON.parse(run.input) as { until?: unknown }).until;
  const time = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(time) && time > run.startedAt ? time : null;
}

/** The key/value rows a pause or the guard (status.ts) lives in (the app's `meta` table). */
export interface PauseMeta {
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  deleteMeta(...keys: string[]): void;
}
/** A pause's meta keys: the run that set it, its end and when it began (epoch ms). */
export interface PauseKeys {
  readonly run: string;
  readonly until: string;
  readonly since: string;
}
/** The pause in force at `now`: its end and when it began (a run that replaces it keeps that), or null. */
export function activePause(
  meta: Pick<PauseMeta, 'getMeta'>,
  keys: PauseKeys,
  now: number,
): { until: number; since: number } | null {
  // One row read without a pause (none, or one that ended), a second only while one holds.
  const until = Number(meta.getMeta(keys.until) ?? '');
  if (!Number.isFinite(until) || until <= now) return null;
  const since = Number(meta.getMeta(keys.since) ?? '');
  return Number.isFinite(since) ? { until, since } : null;
}
/**
 * A pause run applied in its transaction: pause until `until`, or end the pause (until at or before now). Its counters:
 * none for a pause, `ended` (0 or 1) for an end.
 */
export function applyPause(
  meta: PauseMeta,
  keys: PauseKeys,
  runId: string,
  until: number,
  now: number,
): Record<string, number> {
  const current = activePause(meta, keys, now);
  if (until > now) {
    meta.setMeta(keys.run, runId);
    meta.setMeta(keys.until, String(until));
    meta.setMeta(keys.since, String(current?.since ?? now));
    return {};
  }
  meta.deleteMeta(keys.run, keys.until, keys.since);
  return { ended: current === null ? 0 : 1 };
}

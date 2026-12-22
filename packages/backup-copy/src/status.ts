/**
 * What an app reports of its second copy (README "Status"): a closed status, the newest complete copy and the failed
 * job's code in its own status, and in ops-v1 two counters and three warnings. What the pull-back waits for (pull.ts),
 * with the first copy behind it on a new account, counts as a failure too. Without the binding the copy is
 * `not_configured` and reports nothing to ops-v1: a release that has not bound it yet raises no signal.
 */
import { COPY_KEY, type CopyDeps, type CopyState } from './copy.ts';
import { pullWaits } from './pull.ts';

/** not_configured, waiting (a backup to copy, or none yet), copying, ok (the newest backup copied) or failed. */
export type CopyStatus = 'not_configured' | 'waiting' | 'copying' | 'ok' | 'failed';
export const COPY_STATUSES: readonly CopyStatus[] = ['not_configured', 'waiting', 'copying', 'ok', 'failed'];
/** The codes a job ends failed with or the pull-back waits with: the closed keys of `second_copy_failed`'s metric. */
export const COPY_FAILURES: readonly string[] = [
  'storage_error',
  'caller_not_allowed',
  'quota_exceeded',
  'object_too_large',
  'bad_request',
  'key_invalid',
  'copy_conflict',
  'part_missing',
  'part_mismatch',
  'manifest_missing',
  'manifest_invalid',
  'too_many_objects',
  'storage_not_connected',
  'storage_restoring',
  'list_failed',
];

export interface CopyFacts {
  readonly status: CopyStatus;
  /** When the newest complete copy's manifest was created (ms); null before the first. */
  readonly copied_at: number | null;
  /** When the backup that copy holds completed (ms). */
  readonly backup_at: number | null;
  /** The last failed job's code while no copy completed after it, else what the pull-back waits for; null otherwise. */
  readonly code: string | null;
  /** When the copy first found its binding (ms). */
  readonly since: number | null;
  /** The files the last check of a complete copy found gone or changed; absent when none (or no check yet). */
  readonly missing?: number;
}

/** A configured copy's status: copying, failed with a `code`, ok when it holds the newest backup (`newest`), or waiting. */
function statusOf(state: CopyState | undefined, code: string | null, newest: string | undefined): CopyStatus {
  if (state?.job) return 'copying';
  if (code !== null) return 'failed';
  return state?.copied && state.copied.prefix === newest ? 'ok' : 'waiting';
}

/** The copy's facts at the moment: `newest` is the app's newest complete backup. */
export function copyFacts(deps: CopyDeps): CopyFacts {
  if (deps.copies === undefined || deps.source.bucket === undefined)
    return { status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null };
  const state = deps.kv.get<CopyState>(COPY_KEY);
  const copied = state?.copied ?? null;
  const code = state?.failed?.code ?? pullWaits(deps);
  return {
    status: statusOf(state, code, deps.newest?.prefix),
    copied_at: copied?.copied_at ?? null,
    backup_at: copied?.backup_at ?? null,
    code,
    since: state?.since ?? null,
    ...(state?.missing ? { missing: state.missing.files } : {}),
  };
}

export interface CopyWarning {
  readonly code: 'second_copy_failed' | 'second_copy_stale' | 'second_copy_missing';
  readonly metrics: Record<string, number>;
}

/**
 * ops-v1's view: the counters second_copy_at_ms and second_copy_backup_at_ms once a copy completed; the warning
 * second_copy_failed (its code counted) while the last job failed and none completed since, or while the pull-back waits
 * for Storage; the warning second_copy_missing (`copy_missing`) while the last check of a complete copy found files gone;
 * and the warning second_copy_stale when the backup the newest complete copy holds completed more than `staleMs` ago
 * (`age_seconds`), or there is none `staleMs` after the copy found its binding (`has_copy` 0). Nothing when not
 * configured, nor without facts (null or undefined: the app read none).
 */
export function copyOps(
  facts: CopyFacts | null | undefined,
  now: number,
  staleMs: number,
): { counters: Record<string, number>; warnings: CopyWarning[] } {
  const counters: Record<string, number> = {};
  const warnings: CopyWarning[] = [];
  if (facts === null || facts === undefined || facts.status === 'not_configured') return { counters, warnings };
  if (facts.copied_at !== null && facts.backup_at !== null) {
    counters.second_copy_at_ms = facts.copied_at;
    counters.second_copy_backup_at_ms = facts.backup_at;
  }
  if (facts.code !== null) warnings.push({ code: 'second_copy_failed', metrics: { [facts.code]: 1 } });
  if ((facts.missing ?? 0) > 0)
    warnings.push({ code: 'second_copy_missing', metrics: { copy_missing: facts.missing ?? 0 } });
  const since = facts.backup_at ?? facts.since;
  if (since !== null && now - since > staleMs) {
    warnings.push({
      code: 'second_copy_stale',
      metrics:
        facts.backup_at === null
          ? { has_copy: 0 }
          : { age_seconds: Math.max(Math.floor((now - facts.backup_at) / 1000), 0), has_copy: 1 },
    });
  }
  return { counters, warnings };
}

/** One of copyOps' warnings as an ops-v1 signal, with the app's own `severity` (its ops-v1 WARNING). */
export interface CopySignal<S> {
  readonly code: CopyWarning['code'];
  readonly severity: S;
  readonly metrics: Record<string, number>;
}

/**
 * copyOps for an app's ops-v1 status: its counters, and each warning as a signal of `severity` (the app passes its
 * proto's WARNING, so this package needs no proto). Nothing without facts or when not configured.
 */
export function copySignals<S>(
  facts: CopyFacts | null | undefined,
  now: number,
  staleMs: number,
  severity: S,
): { counters: Record<string, number>; signals: CopySignal<S>[] } {
  const { counters, warnings } = copyOps(facts, now, staleMs);
  return { counters, signals: warnings.map((warning) => ({ code: warning.code, severity, metrics: warning.metrics })) };
}

/** Whether copyOps warns second_copy_stale at `now`: what an app's backup status says of its copy. */
export function copyStale(facts: CopyFacts, now: number, staleMs: number): boolean {
  return copyOps(facts, now, staleMs).warnings.some((warning) => warning.code === 'second_copy_stale');
}

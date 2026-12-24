/**
 * The releases of the last two weeks as 发布 and 总览 draw them (docs/design.md "Releases"), from GetReleaseHistory:
 * every release with its commit's times, counted by the browser's days. Pure functions.
 */
import type { ReleaseHistory, ReleasedCommit } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import { lastDays, type Day } from './overview';

const MINUTE = 60_000;

/** One unit going live. */
export interface Release {
  readonly unit: string;
  readonly at: number;
  readonly attempt: number;
  readonly commit: ReleasedCommit;
}

/** Every release, oldest first. */
export function releases(history: ReleaseHistory): Release[] {
  return history.commits
    .flatMap((commit) =>
      commit.units.map(({ unit, live_at, attempt }) => ({ unit, at: Date.parse(live_at), attempt, commit })),
    )
    .sort((a, b) => a.at - b.at);
}

const inside = (at: number, day: Day): boolean => at >= day.from && at < day.to;

/**
 * How many went live on each day; a day before the record began is unknown, not zero. It begins with the first of `all`,
 * or, where `all` is only one unit's, with the first of the whole history: `recorded`.
 */
export function perDay(
  all: readonly Release[],
  days: readonly Day[],
  recorded: readonly Release[] = all,
): (number | null)[] {
  const first = recorded[0]?.at ?? Number.POSITIVE_INFINITY;
  return days.map((day) => (day.to <= first ? null : all.filter((release) => inside(release.at, day)).length));
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] as number;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
}

/** A commit's stretches in minutes: from its merge to its first unit live, and what of that its checks took. */
export interface Lead {
  readonly at: number;
  readonly total: number;
  readonly checks: number | null;
}

/** When a commit's first unit went live. */
export const liveAt = (commit: ReleasedCommit): number =>
  Math.min(...commit.units.map((unit) => Date.parse(unit.live_at)));

/**
 * The lead of every commit whose merge is known, by the time its first unit went live, in the days the pages show: the
 * record goes back a day more, and a median over it would count what no chart draws.
 */
export function leads(history: ReleaseHistory): Lead[] {
  const from = lastDays(new Date(history.generated_at))[0]?.from ?? 0;
  return history.commits.flatMap((commit) => {
    const live = liveAt(commit);
    if (commit.merged_at === null || !Number.isFinite(live) || live < from) return [];
    const merged = Date.parse(commit.merged_at);
    const checked = commit.checked_at === null ? null : Date.parse(commit.checked_at);
    // A release its own CI run made can precede the end of that run: then the checks' time is not known apart.
    const known = checked !== null && checked >= merged && checked <= live;
    return [{ at: live, total: (live - merged) / MINUTE, checks: known ? (checked - merged) / MINUTE : null }];
  });
}

/** The median of `pick` over each day's leads; null for a day without one. */
export function medianPerDay(
  all: readonly Lead[],
  days: readonly Day[],
  pick: (lead: Lead) => number | null,
): (number | null)[] {
  return days.map((day) =>
    median(
      all
        .filter((lead) => inside(lead.at, day))
        .map(pick)
        .filter((value) => value !== null),
    ),
  );
}

/** Minutes in words: 11 分钟, 1 小时 5 分. */
export function minutes(value: number): string {
  const whole = Math.max(1, Math.round(value));
  if (whole < 60) return `${String(whole)} 分钟`;
  const rest = whole % 60;
  return `${String(Math.floor(whole / 60))} 小时${rest === 0 ? '' : ` ${String(rest)} 分`}`;
}

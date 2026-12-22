/**
 * The releases of the last two weeks (docs/design.md "Releases"): history.json of the `deploy-state` branch
 * (tools/deploy-state/history.py), read with the ledger's other files (release-ledger.ts), as GetReleaseHistory answers
 * it. What is kept: commit SHAs, times, unit names and opaque ids, attempts; nothing else of the file.
 *
 * The file holds some 1,800 releases of 450 commits, over one stored document's 64 KiB: HomeState keeps one document per
 * UTC day of a commit's newest release (`release_history:<day>`) and rewrites only the days a read changed.
 */
import type { ReleasedCommit, ReleaseHistory } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import type { PrivateReleaseUnit } from './private-catalog.ts';
import { iso, isoOrNull, parseTimestamp, utcDay } from './time.ts';

export const HISTORY_FILE = 'history.json';
/** The days' document keys, and the first key after them. */
export const HISTORY_PREFIX = 'release_history:';
export const HISTORY_END = 'release_history;';
/** tools/deploy-state/history.py FORMAT. */
const FORMAT = 'release-history-v1';
/** The commits an answer carries (history.py COMMITS_MAX). */
export const HISTORY_COMMITS_MAX = 600;
/** The units kept of a commit. */
const UNITS_MAX = 48;
const ATTEMPTS_MAX = 100;
const SHA = /^[0-9a-f]{40}$/;
/** A unit's name, or a private one's opaque id (which starts with a digit as often as not). */
const UNIT = /^(?:[a-z][a-z0-9-]{0,39}|[0-9a-f]{16})$/;
const OPAQUE_ID = /^[0-9a-f]{16}$/;

/** A commit as kept: its SHA, when it was merged and checked (epoch ms), and per unit when it went live. */
export interface CommitRow {
  readonly source: string;
  readonly merged: number | null;
  readonly checked: number | null;
  readonly units: Readonly<Record<string, number>>;
  /** Units released at a later attempt than the first. */
  readonly attempts?: Readonly<Record<string, number>>;
}

/** The kept commits by the UTC day of their newest release. */
export type HistoryDays = Readonly<Record<string, readonly CommitRow[]>>;

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function commitRow(value: unknown): CommitRow | null {
  const row = record(value);
  if (typeof row.source !== 'string' || !SHA.test(row.source)) return null;
  const units: Record<string, number> = {};
  for (const [unit, at] of Object.entries(record(row.units))) {
    const live = parseTimestamp(at);
    if (UNIT.test(unit) && live !== null && Object.keys(units).length < UNITS_MAX) units[unit] = live;
  }
  if (Object.keys(units).length === 0) return null;
  const attempts = Object.entries(record(row.attempts)).filter(
    (entry): entry is [string, number] =>
      entry[0] in units && Number.isInteger(entry[1]) && Number(entry[1]) > 1 && Number(entry[1]) <= ATTEMPTS_MAX,
  );
  return {
    source: row.source,
    merged: parseTimestamp(row.merged_at),
    checked: parseTimestamp(row.checked_at),
    units,
    ...(attempts.length === 0 ? {} : { attempts: Object.fromEntries(attempts) }),
  };
}

/** history.json as kept; null when it is not one. */
export function parseHistory(value: unknown): HistoryDays | null {
  const doc = record(value);
  if (doc.format !== FORMAT || !Array.isArray(doc.commits)) return null;
  const days: Record<string, CommitRow[]> = {};
  for (const commit of doc.commits.slice(0, HISTORY_COMMITS_MAX) as unknown[]) {
    const row = commitRow(commit);
    if (row === null) continue;
    (days[utcDay(Math.max(...Object.values(row.units)))] ??= []).push(row);
  }
  return days;
}

/** A unit as the page names it: a private one by its catalogue entry, as in the releases view. */
function unitName(unit: string, entries: ReadonlyMap<string, string>): string {
  if (!OPAQUE_ID.test(unit)) return unit;
  return entries.get(unit) ?? `private-${unit.slice(0, 8)}`;
}

/** GetReleaseHistory's answer from the kept days, the newest release first. */
export function releaseHistoryView(
  days: HistoryDays,
  releaseUnits: readonly PrivateReleaseUnit[],
  now: number,
): ReleaseHistory {
  const entries = new Map(releaseUnits.map((item) => [item.id, item.entry]));
  const newest = (row: CommitRow) => Math.max(...Object.values(row.units));
  const commits = Object.values(days)
    .flat()
    .sort((a, b) => newest(b) - newest(a))
    .slice(0, HISTORY_COMMITS_MAX)
    .map((row): ReleasedCommit => ({
      source: row.source,
      merged_at: isoOrNull(row.merged),
      checked_at: isoOrNull(row.checked),
      units: Object.entries(row.units)
        .sort(([, a], [, b]) => a - b)
        .map(([unit, live]) => ({
          unit: unitName(unit, entries),
          live_at: iso(live),
          attempt: row.attempts?.[unit] ?? 1,
        })),
    }));
  return { name: 'releaseHistory', generated_at: iso(now), commits };
}

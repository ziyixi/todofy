/**
 * Synthetic GetSystemOverview and GetReleaseHistory answers (dashboard.ui.v1) for the UI tests, on the scenarios' clock
 * (fixtures.ts NOW). Two weeks of three apps: one with a morning's outage and an afternoon's small trouble, one always
 * fine, one first seen a few days ago. Made-up numbers and commits.
 */
import type { ReleaseHistory, ReleasedCommit } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import type { MapStop, SystemOverview, Throughput } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import { NOW } from './fixtures';
import { MAIN, sha } from './releases-fixtures';

/** A scenario's answers to what 总览 reads beside the views. */
export interface OverviewAnswers {
  /** 总览's two weeks (GetSystemOverview); absent: systemOverview(); null: the read fails. */
  systemOverview?: SystemOverview | null;
  /** The releases of two weeks (GetReleaseHistory); absent: releaseHistory(); null: the read fails. */
  releaseHistory?: ReleaseHistory | null;
}

const HALF_HOUR = 30 * 60_000;
const DAY = 86_400_000;
/** The start of the first half hour: a day before the owner's fourteen, as the Worker answers it. */
export const STARTS_AT = '2026-09-15T17:00:00.000Z';
const HALF_HOURS = (NOW.getTime() - Date.parse(STARTS_AT)) / HALF_HOUR;

const isoAt = (ms: number): string => new Date(ms).toISOString();

/** `levels` that are fine but for the runs given, each from an instant for so many half hours. */
export function levels(runs: readonly (readonly [from: string, letters: string])[] = []): string {
  const all = 'o'.repeat(HALF_HOURS).split('');
  for (const [from, letters] of runs)
    [...letters].forEach(
      (letter, index) => (all[(Date.parse(from) - Date.parse(STARTS_AT)) / HALF_HOUR + index] = letter),
    );
  return all.join('');
}

function throughput(unit: string, day: number, patch: Partial<Throughput> = {}): Throughput {
  return {
    unit,
    last_day: day,
    last_week: day * 6,
    days: Array.from({ length: 8 }, (_, index) => ({
      day: isoAt(NOW.getTime() - (7 - index) * DAY).slice(0, 10),
      value: day - 7 + index,
    })),
    hours: [],
    ...patch,
  };
}

const stop = (id: string, title: string, place: [number, number], patch: Partial<MapStop> = {}): MapStop => ({
  id,
  title,
  entry: null,
  column: place[0],
  row: place[1],
  throughput: null,
  last_at: null,
  ...patch,
});

export function systemOverview(patch: Partial<SystemOverview> = {}): SystemOverview {
  return {
    name: 'systemOverview',
    generated_at: NOW.toISOString(),
    starts_at: STARTS_AT,
    entries: [
      {
        id: 'mail-hero',
        // 09-28 in Shanghai: an hour down at 09:00, then half an hour of small trouble at 14:00.
        levels: levels([
          ['2026-09-28T01:00:00.000Z', 'cc'],
          ['2026-09-28T06:00:00.000Z', 'w'],
        ]),
        episodes: [
          {
            code: 'unreachable',
            critical: true,
            opened_at: '2026-09-28T01:00:00.000Z',
            last_at: '2026-09-28T02:00:00.000Z',
          },
        ],
      },
      { id: 'todofy', levels: levels(), episodes: [] },
      { id: 'links', levels: levels().replace(/^o{480}/, '-'.repeat(480)), episodes: [] },
    ],
    stops: [
      stop('mail', '邮箱', [0, 0]),
      stop('mail-hero', '收件', [1, 0], {
        entry: 'mail-hero',
        throughput: throughput('封', 37, {
          hours: Array.from({ length: 24 }, (_, index) => ({
            starts_at: isoAt(NOW.getTime() - (24 - index) * 3_600_000),
            value: index % 3,
          })),
        }),
      }),
      stop('todofy', '日报', [2, 0], { entry: 'todofy', last_at: '2026-09-29T16:10:00.000Z' }),
      stop('links', '短链接', [2, 1], { entry: 'links', throughput: throughput('次', 5) }),
    ],
    links: [
      { source: 'mail', target: 'mail-hero', via: null, last_day: 37, last_week: 222 },
      { source: 'mail-hero', target: 'todofy', via: null, last_day: null, last_week: null },
    ],
    base: [stop('model-router', '模型', [0, 0], { entry: 'model-router', throughput: throughput('次调用', 120) })],
    spend: {
      usd: 58,
      providers: [
        { provider: 'anthropic', usd: 50 },
        { provider: 'gemini', usd: 8 },
      ],
      read_at: '2026-09-29T16:30:00.000Z',
    },
    ...patch,
  };
}

/** A commit merged at `merged`, checked and live so many minutes later. */
function commit(
  source: string,
  merged: string,
  units: readonly (readonly [unit: string, minutes: number, attempt?: number])[],
  checked: number | null = 8,
): ReleasedCommit {
  const at = Date.parse(merged);
  return {
    source,
    merged_at: merged,
    checked_at: checked === null ? null : isoAt(at + checked * 60_000),
    units: units.map(([unit, minutes, attempt = 1]) => ({ unit, live_at: isoAt(at + minutes * 60_000), attempt })),
  };
}

/** Three commits: today's of two units, yesterday's that took a second try, and one of last week with less known. */
export function releaseHistory(patch: Partial<ReleaseHistory> = {}): ReleaseHistory {
  return {
    name: 'releaseHistory',
    generated_at: NOW.toISOString(),
    commits: [
      commit(MAIN, '2026-09-29T16:20:00.000Z', [
        ['mail-hero', 12],
        ['tasks', 15],
      ]),
      commit(sha(0x2c71a09), '2026-09-28T09:00:00.000Z', [['watch', 40, 2]], 10),
      { ...commit(sha(0x1b0c4d2), '2026-09-22T03:00:00.000Z', [['mail-hero', 20]], null), merged_at: null },
    ],
    ...patch,
  };
}

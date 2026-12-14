/**
 * The installed Mac app's version against its update feed (UpdateMacApp, ops-v1 `mac_app_behind`). The Mac app
 * reports the version and build it runs about every REPORT_MS; Tasks reads the feed's newest release at most every
 * FEED_READ_MS while reports come, and counts how long the app has run behind it: each report adds the time since the
 * one before, at most GAP_MAX_MS (a Mac that slept adds nothing), and the count starts again when the app's build rose
 * (it updated, maybe to a release that is no longer the newest) or caught up. Past BEHIND_LIMIT_MS the status warns,
 * until a report shows the app caught up or no report came for REPORT_STALE_MS (the app is gone or the Mac is off).
 *
 * The state is the jobs object's key `mac_app` (jobs.ts): not in D1, so no backup holds it and a restore leaves it.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** How often the Mac app reports (tasks/mac, `Updater.report`). */
export const REPORT_MS = 30 * MINUTE_MS;
/** The most one report adds to the time behind: two missed reports; longer, the Mac slept or the app was closed. */
export const GAP_MAX_MS = 2 * REPORT_MS;
/** How long the app may run behind the feed's newest release before the status warns (`mac_app_behind`). */
export const BEHIND_LIMIT_MS = 6 * HOUR_MS;
/** With no report for this long the app is taken as gone, and the status says nothing of it. */
export const REPORT_STALE_MS = 7 * 24 * HOUR_MS;
/** The feed is read at most this often, and only while reports come. */
export const FEED_READ_MS = HOUR_MS;
/** The update feed Sparkle reads (tasks/mac/project.yml SUFeedURL): one item, the newest release. */
export const FEED_URL = 'https://github.com/ziyixi/todofy/releases/download/tasks-mac-appcast/appcast.xml';
/** The largest build a report or the feed may name. */
export const BUILD_MAX = 1_000_000_000;
const VERSION = /^\d{1,9}(?:\.\d{1,9}){1,3}$/;

/** The newest release in the feed. */
export interface FeedRelease {
  version: string;
  build: number;
  /** When it was published (ms). */
  published_at: number;
}
/** The jobs object's key `mac_app`. */
export interface MacAppState {
  version: string;
  build: number;
  reported_at: number;
  /** How long the app has run behind the feed's newest release, counted at reports (ms). */
  behind_ms: number;
  /** The feed's newest release as last read; null before a read succeeded. */
  feed: FeedRelease | null;
  /** When the feed was last read, whether or not the read succeeded; null before the first. */
  feed_read_at: number | null;
}
/** What the app reports. */
export interface MacAppReport {
  version: string;
  build: number;
}

/** Whether `version` and `build` are what an app bundle carries (two to four numbers; a whole build in range). */
export function validReport(report: MacAppReport): boolean {
  return (
    VERSION.test(report.version) && Number.isInteger(report.build) && report.build >= 1 && report.build <= BUILD_MAX
  );
}

/** The feed's newest release: its first item's sparkle:version, shortVersionString and pubDate; null if unreadable. */
export function parseFeed(xml: string): FeedRelease | null {
  const item = /<item>([\s\S]*?)<\/item>/.exec(xml)?.[1];
  if (item === undefined) return null;
  const field = (name: string) => new RegExp(`<${name}>([^<]{1,64})</${name}>`).exec(item)?.[1]?.trim() ?? '';
  const build = Number(field('sparkle:version'));
  const version = field('sparkle:shortVersionString');
  const publishedAt = Date.parse(field('pubDate'));
  if (!validReport({ version, build }) || !Number.isFinite(publishedAt)) return null;
  return { version, build, published_at: publishedAt };
}

/** Whether the feed is due to be read at `now`. */
export function feedDue(state: MacAppState | undefined, now: number): boolean {
  const readAt = state?.feed_read_at ?? null;
  return readAt === null || now - readAt >= FEED_READ_MS || now < readAt;
}

/**
 * The state after `report` at `now`. `feed` is what a read at this report found (undefined: not read, null: the read
 * failed); without a newer read the last one stands.
 */
export function recordReport(
  previous: MacAppState | undefined,
  report: MacAppReport,
  feed: FeedRelease | null | undefined,
  now: number,
): MacAppState {
  const known = feed ?? previous?.feed ?? null;
  const behind = known !== null && report.build < known.build;
  const updated = previous !== undefined && report.build > previous.build;
  const gap = previous === undefined ? 0 : Math.min(Math.max(now - previous.reported_at, 0), GAP_MAX_MS);
  return {
    version: report.version,
    build: report.build,
    reported_at: now,
    behind_ms: behind && !updated ? (previous?.behind_ms ?? 0) + gap : 0,
    feed: known,
    feed_read_at: feed === undefined ? (previous?.feed_read_at ?? null) : now,
  };
}

interface Signal {
  code: string;
  severity: Severity;
  metrics: Record<string, number>;
}

/**
 * The status's view: the installed and newest builds and the report's age as counters, and `mac_app_behind` (warning:
 * `behind_hours`, the builds) once the app ran behind for BEHIND_LIMIT_MS. Nothing before a report, or once the last
 * is REPORT_STALE_MS old.
 */
export function macAppOps(
  state: MacAppState | null,
  now: number,
): { counters: Record<string, number>; signals: Signal[] } {
  if (state === null || now - state.reported_at > REPORT_STALE_MS) return { counters: {}, signals: [] };
  const builds = { mac_app_build: state.build, mac_feed_build: state.feed?.build ?? 0 };
  const counters = { ...builds, mac_report_age_hours: Math.max(0, Math.floor((now - state.reported_at) / HOUR_MS)) };
  if (state.behind_ms < BEHIND_LIMIT_MS) return { counters, signals: [] };
  const metrics = { behind_hours: Math.floor(state.behind_ms / HOUR_MS), ...builds };
  return { counters, signals: [{ code: 'mac_app_behind', severity: Severity.WARNING, metrics }] };
}

/** The bytes of the feed Tasks reads at most: one item is under a kilobyte. */
const FEED_BYTES_MAX = 64 * 1024;

/** The feed's newest release, read once (FEED_URL, five seconds at most); null when the read or the feed fails. */
export async function readFeed(fetcher: typeof fetch = fetch): Promise<FeedRelease | null> {
  try {
    const response = await fetcher(FEED_URL, { signal: AbortSignal.timeout(5000), redirect: 'follow' });
    if (!response.ok) return null;
    const text = await response.text();
    return text.length > FEED_BYTES_MAX ? null : parseFeed(text);
  } catch {
    return null;
  }
}

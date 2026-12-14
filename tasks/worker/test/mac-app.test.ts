/**
 * The Mac app's version against its update feed (src/mac-app.ts, src/mac-app-api.ts): the feed's newest item, how a
 * report counts the time behind (capped gaps, a start over when the app updated or caught up), the status's counters
 * and `mac_app_behind`, the feed read, and the RPC's checks. Synthetic values only.
 */
import { create } from '@ziyixi/proto/protobuf';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { MacAppSchema, UpdateMacAppRequestSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { expect, test } from 'vitest';
import type { Env } from '../src/env.ts';
import { updateMacApp } from '../src/mac-app-api.ts';
import {
  BEHIND_LIMIT_MS,
  FEED_READ_MS,
  FEED_URL,
  GAP_MAX_MS,
  REPORT_MS,
  REPORT_STALE_MS,
  feedDue,
  macAppOps,
  parseFeed,
  readFeed,
  recordReport,
  type FeedRelease,
  type MacAppReport,
  type MacAppState,
} from '../src/mac-app.ts';

const NOW = Date.parse('2030-04-15T12:00:00Z');
const HOUR_MS = 3_600_000;
const FEED = `<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
  <channel>
    <title>Tasks</title>
    <item>
      <title>1.0.2930</title>
      <pubDate>Mon, 15 Apr 2030 10:00:00 +0000</pubDate>
      <sparkle:version>2930</sparkle:version>
      <sparkle:shortVersionString>1.0.2930</sparkle:shortVersionString>
      <enclosure url="https://example.test/Tasks.zip" length="1" type="application/octet-stream"/>
    </item>
  </channel>
</rss>`;
const RELEASE: FeedRelease = { version: '1.0.2930', build: 2930, published_at: Date.parse('2030-04-15T10:00:00Z') };
const OLD: MacAppReport = { version: '1.0.2920', build: 2920 };

/** Reports of `report` every `every` ms from `start`, the first reading `feed`; the state after the last. */
function reports(count: number, report: MacAppReport, every = REPORT_MS, start = NOW): MacAppState {
  let state: MacAppState | undefined;
  for (let index = 0; index < count; index += 1)
    state = recordReport(state, report, index === 0 ? RELEASE : undefined, start + index * every);
  if (state === undefined) throw new Error('no report');
  return state;
}

test("parseFeed reads the first item's build, version and publish time; anything else is null", () => {
  expect(parseFeed(FEED)).toEqual(RELEASE);
  expect(parseFeed('<rss></rss>')).toBeNull();
  expect(parseFeed(FEED.replace('<sparkle:version>2930', '<sparkle:version>x'))).toBeNull();
  expect(parseFeed(FEED.replace('1.0.2930</sparkle:short', 'one</sparkle:short'))).toBeNull();
  expect(parseFeed(FEED.replace('Mon, 15 Apr 2030 10:00:00 +0000', 'soon'))).toBeNull();
  expect(parseFeed(FEED.replace('>2930<', '>0<'))).toBeNull();
});

test('feedDue: at the first report, an hour after the last read, and when the clock went back', () => {
  expect(feedDue(undefined, NOW)).toBe(true);
  const read = recordReport(undefined, OLD, RELEASE, NOW);
  expect(feedDue(read, NOW + FEED_READ_MS - 1)).toBe(false);
  expect(feedDue(read, NOW + FEED_READ_MS)).toBe(true);
  expect(feedDue(read, NOW - 1)).toBe(true);
  // A failed read counts as a read: the next try waits the hour too.
  const failed = recordReport(undefined, OLD, null, NOW);
  expect(failed.feed).toBeNull();
  expect(feedDue(failed, NOW + FEED_READ_MS - 1)).toBe(false);
});

test('recordReport adds the time since the last report while behind, at most GAP_MAX_MS a report', () => {
  const first = recordReport(undefined, OLD, RELEASE, NOW);
  expect(first).toEqual({
    version: '1.0.2920',
    build: 2920,
    reported_at: NOW,
    behind_ms: 0,
    feed: RELEASE,
    feed_read_at: NOW,
  });
  const second = recordReport(first, OLD, undefined, NOW + REPORT_MS);
  expect(second.behind_ms).toBe(REPORT_MS);
  expect(second.feed).toEqual(RELEASE);
  expect(second.feed_read_at).toBe(NOW);
  // A Mac that slept for a day adds only GAP_MAX_MS.
  expect(recordReport(second, OLD, undefined, NOW + REPORT_MS + 24 * HOUR_MS).behind_ms).toBe(REPORT_MS + GAP_MAX_MS);
  // A clock that went back adds nothing.
  expect(recordReport(second, OLD, undefined, NOW).behind_ms).toBe(REPORT_MS);
  // A failed read keeps the release read before.
  expect(recordReport(second, OLD, null, NOW + 2 * REPORT_MS).feed).toEqual(RELEASE);
});

test('recordReport starts over when the app updated or caught up, and never counts without a known release', () => {
  const behind = reports(20, OLD);
  expect(behind.behind_ms).toBe(19 * REPORT_MS);
  // Updated to a release that is no longer the newest: the count starts again.
  const updated = recordReport(behind, { version: '1.0.2925', build: 2925 }, undefined, NOW + 20 * REPORT_MS);
  expect(updated.behind_ms).toBe(0);
  expect(recordReport(updated, { version: '1.0.2925', build: 2925 }, undefined, NOW + 21 * REPORT_MS).behind_ms).toBe(
    REPORT_MS,
  );
  const current = recordReport(behind, { version: '1.0.2930', build: 2930 }, undefined, NOW + 20 * REPORT_MS);
  expect(current.behind_ms).toBe(0);
  // A build newer than the feed (a local build) is not behind.
  expect(recordReport(current, { version: '1.0.2931', build: 2931 }, undefined, NOW + 21 * REPORT_MS).behind_ms).toBe(
    0,
  );
  let unknown: MacAppState | undefined;
  for (let index = 0; index < 20; index += 1) unknown = recordReport(unknown, OLD, null, NOW + index * REPORT_MS);
  expect(unknown?.behind_ms).toBe(0);
});

test('macAppOps: the builds and report age; mac_app_behind past six hours behind; nothing before a report or once stale', () => {
  expect(macAppOps(null, NOW)).toEqual({ counters: {}, signals: [] });
  const fresh = reports(2, OLD);
  const at = fresh.reported_at + 90 * 60_000;
  expect(macAppOps(fresh, at)).toEqual({
    counters: { mac_app_build: 2920, mac_feed_build: 2930, mac_report_age_hours: 1 },
    signals: [],
  });
  const count = BEHIND_LIMIT_MS / REPORT_MS;
  const almost = reports(count, OLD);
  expect(almost.behind_ms).toBe(BEHIND_LIMIT_MS - REPORT_MS);
  expect(macAppOps(almost, almost.reported_at).signals).toEqual([]);
  const behind = reports(count + 1, OLD);
  expect(macAppOps(behind, behind.reported_at)).toEqual({
    counters: { mac_app_build: 2920, mac_feed_build: 2930, mac_report_age_hours: 0 },
    signals: [
      {
        code: 'mac_app_behind',
        severity: Severity.WARNING,
        metrics: { behind_hours: 6, mac_app_build: 2920, mac_feed_build: 2930 },
      },
    ],
  });
  expect(macAppOps(behind, behind.reported_at + REPORT_STALE_MS)).not.toEqual({ counters: {}, signals: [] });
  expect(macAppOps(behind, behind.reported_at + REPORT_STALE_MS + 1)).toEqual({ counters: {}, signals: [] });
  const unread = recordReport(undefined, OLD, null, NOW);
  expect(macAppOps(unread, NOW).counters).toEqual({ mac_app_build: 2920, mac_feed_build: 0, mac_report_age_hours: 0 });
});

test('readFeed reads the feed once and gives null for a failed answer, a body too large or an error', async () => {
  const urls: string[] = [];
  const answer = (body: string, status = 200) =>
    ((url: string) => {
      urls.push(url);
      return Promise.resolve(new Response(body, { status }));
    }) as unknown as typeof fetch;
  expect(await readFeed(answer(FEED))).toEqual(RELEASE);
  expect(urls).toEqual([FEED_URL]);
  expect(await readFeed(answer(FEED, 404))).toBeNull();
  expect(await readFeed(answer(FEED + ' '.repeat(70_000)))).toBeNull();
  expect(await readFeed(() => Promise.reject(new Error('offline')))).toBeNull();
});

/** An Env whose jobs object records each report it gets and answers the state of one report at NOW. */
function reportEnv(seen: MacAppReport[]): Env {
  return {
    JOBS: {
      idFromName: (name: string) => name,
      get: () => ({
        reportMacApp: (report: MacAppReport) => {
          seen.push(report);
          return Promise.resolve(recordReport(undefined, report, RELEASE, NOW));
        },
      }),
    },
  } as unknown as Env;
}

const request = (macApp: { name?: string; version?: string; build?: number }, paths = ['version', 'build']) =>
  create(UpdateMacAppRequestSchema, {
    macApp: create(MacAppSchema, { name: 'macApp', version: '1.0.2920', build: 2920, ...macApp }),
    updateMask: { paths },
  });

test('updateMacApp passes a whole report to the jobs object and answers the feed beside it', async () => {
  const seen: MacAppReport[] = [];
  const answer = await updateMacApp(reportEnv(seen), request({}));
  expect(seen).toEqual([OLD]);
  expect(answer.name).toBe('macApp');
  expect(answer.version).toBe('1.0.2920');
  expect(answer.build).toBe(2920);
  expect(answer.feedVersion).toBe('1.0.2930');
  expect(answer.feedBuild).toBe(2930);
  expect(Number(answer.reportTime?.seconds)).toBe(NOW / 1000);
  expect(Number(answer.feedPublishTime?.seconds)).toBe(RELEASE.published_at / 1000);
});

test('updateMacApp refuses another name, a partial mask and values no app bundle carries', async () => {
  const seen: MacAppReport[] = [];
  const env = reportEnv(seen);
  const refused = async (input: ReturnType<typeof request>) => {
    const error = await updateMacApp(env, input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe(Code.INVALID_ARGUMENT);
  };
  await refused(request({ name: 'macApps/1' }));
  await refused(request({}, ['version']));
  await refused(request({}, ['version', 'build', 'name']));
  await refused(request({ version: '1' }));
  await refused(request({ version: '1.0.0.0.0' }));
  await refused(request({ version: 'v1.0' }));
  await refused(request({ build: 0 }));
  await refused(request({ build: 1_000_000_001 }));
  expect(seen).toEqual([]);
});

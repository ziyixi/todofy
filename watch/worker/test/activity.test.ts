/** The hourly counts behind GetActivity (src/activity.ts), on real SQLite. Synthetic watches only. */
import { ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { expect, it } from 'vitest';
import { activityMessage, countCheck, countDecision, countFailure, readMethod } from '../src/activity.ts';
import { ACTIVITY_KEPT_MS, ACTIVITY_SHOWN_MS, BROKEN_AFTER_FAILURES, DAY, HOUR } from '../src/limits.ts';
import { Store } from '../src/store.ts';
import { sqlStorage } from './sqlite.ts';

const NOW = Date.parse('2026-10-30T12:20:00Z');
const HOURS = ACTIVITY_SHOWN_MS / HOUR + 1;

function migrated(): Store {
  const store = new Store(sqlStorage());
  store.migrate();
  return store;
}

const change = (store: Store, id: string, state: string, at: number) =>
  store.run(
    `INSERT INTO changes (id, watch_id, state, trigger_kind, summary, added, removed, diff, detect_time)
     VALUES (?, 'one', ?, 'any_change', 'Synthetic change', 1, 0, '[]', ?)`,
    id,
    state,
    at,
  );

it('counts what an hour holds, by watch and by way of reading', () => {
  const store = migrated();
  countDecision(store, 'one', NOW - DAY, 'confirmed');
  countDecision(store, 'one', NOW - DAY + 60_000, 'confirmed');
  countDecision(store, 'one', NOW - DAY, 'suppressed');
  for (let failures = 1; failures <= BROKEN_AFTER_FAILURES + 1; failures += 1)
    countFailure(store, 'two', NOW, failures);
  countCheck(store, { method: 'http', now: NOW, failed: false, answerMs: 420.4 });
  countCheck(store, { method: 'http', now: NOW, failed: true, answerMs: null });
  // The page answered and its text could not be read: a failed check whose answer still took its time.
  countCheck(store, { method: 'http', now: NOW, failed: true, answerMs: 80 });
  countCheck(store, { method: 'browser', now: NOW - HOUR, failed: false, answerMs: 7_000 });

  const activity = activityMessage(store, NOW);
  expect(activity.name).toBe('activity');
  const start = Number(activity.startTime?.seconds) * 1000;
  expect(start).toBe(Math.floor((NOW - ACTIVITY_SHOWN_MS) / HOUR) * HOUR);
  expect(Number(activity.recordStartTime?.seconds) * 1000).toBe(Math.floor(NOW / HOUR) * HOUR - HOUR);
  expect(
    activity.watches.map(({ watch, hours }) => [
      watch,
      hours.map((hour) => [
        hour.hourOffset,
        hour.confirmedChangeCount,
        hour.suppressedChangeCount,
        hour.failedCheckCount,
        hour.brokenCheckCount,
      ]),
    ]),
  ).toEqual([
    ['watches/one', [[HOURS - 25, 2, 1, 0, 0]]],
    ['watches/two', [[HOURS - 1, 0, 0, BROKEN_AFTER_FAILURES + 1, 2]]],
  ]);
  const [http, browser, api] = activity.reads;
  expect([http?.method, browser?.method, api?.method]).toEqual([
    ReadActivity_Method.DIRECT,
    ReadActivity_Method.BROWSER,
    ReadActivity_Method.API,
  ]);
  expect(http?.checkCounts).toHaveLength(HOURS);
  expect(http?.checkCounts.at(-1)).toBe(3);
  expect(http?.failedCheckCounts.at(-1)).toBe(2);
  expect(http?.answerCounts.at(-1)).toBe(2);
  expect(http?.answerDurationMs.at(-1)).toBe(500);
  expect(browser?.answerDurationMs.at(-2)).toBe(7_000);
  expect(api?.checkCounts.every((count) => count === 0)).toBe(true);
});

it('begins with the changes still kept, once, and says that no check was counted yet', () => {
  const store = migrated();
  store.run(`DROP TABLE check_hours`);
  store.run(`DROP TABLE watch_hours`);
  store.run(`UPDATE meta SET value = '7' WHERE key = 'schema_version'`);
  change(store, 'a', 'confirmed', NOW - 2 * HOUR);
  change(store, 'b', 'acknowledged', NOW - 2 * HOUR);
  change(store, 'c', 'suppressed', NOW - 2 * HOUR);
  change(store, 'd', 'pending', NOW - HOUR);
  store.migrate();
  // A rollback to the older version, then this one again: what is counted stays.
  store.run(`UPDATE meta SET value = '7' WHERE key = 'schema_version'`);
  store.migrate();
  const activity = activityMessage(store, NOW);
  expect(Number(activity.recordStartTime?.seconds) * 1000).toBe(NOW);
  expect(activity.watches).toHaveLength(1);
  expect(activity.watches[0]?.hours).toMatchObject([
    { hourOffset: HOURS - 3, confirmedChangeCount: 2, suppressedChangeCount: 1, failedCheckCount: 0 },
  ]);
});

it('drops old hours, and the hours of a deleted watch', () => {
  const store = migrated();
  countDecision(store, 'one', NOW - ACTIVITY_KEPT_MS - HOUR, 'confirmed');
  countDecision(store, 'one', NOW, 'confirmed');
  countDecision(store, 'two', NOW, 'confirmed');
  countCheck(store, { method: 'api', now: NOW - ACTIVITY_KEPT_MS - HOUR, failed: false, answerMs: 1 });
  store.pruneGlobal(NOW);
  expect(store.count(`SELECT count(*) AS n FROM check_hours`)).toBe(0);
  expect(store.all(`SELECT watch_id FROM watch_hours ORDER BY watch_id`)).toEqual([
    { watch_id: 'one' },
    { watch_id: 'two' },
  ]);
  store.deleteWatch('one');
  expect(store.all(`SELECT watch_id FROM watch_hours`)).toEqual([{ watch_id: 'two' }]);
});

it('tells a page opened in a browser, JSON and everything else apart', () => {
  expect(readMethod({ fetcher: 'browser', source: { kind: 'json', path: '$' } })).toBe('browser');
  expect(readMethod({ fetcher: 'http', source: { kind: 'json', path: '$' } })).toBe('api');
  expect(readMethod({ fetcher: 'http', source: { kind: 'feed', includeSummaries: false } })).toBe('http');
});

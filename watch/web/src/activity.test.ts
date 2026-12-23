/** The hourly counts as the owner's days (activity.ts). The tests run in Asia/Shanghai (test/setup.ts). */
import { describe, expect, it } from 'vitest';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { ActivitySchema, ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { BlockSource_Kind, Watch_Fetcher, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import {
  averageSeconds,
  changeHours,
  changesWithin,
  chartWatches,
  checkTotals,
  DAYS,
  dayOf,
  daysOf,
  dayStarts,
  dayTotals,
  historyOf,
  intervalCounts,
  methodOf,
} from './activity.ts';
import { watch } from './test/fakeServer.ts';

const HOUR = 3_600_000;
/** 16:00 in Shanghai. */
const NOW = Date.parse('2026-10-01T08:00:00Z');
const START = NOW - 29 * 24 * HOUR;
const HOURS = 29 * 24 + 1;
const TODAY = DAYS - 1;

/** An hourly list that holds `counts` at the given hours before now. */
const hourly = (counts: Readonly<Record<number, number>>) =>
  Array.from({ length: HOURS }, (_, hour) => counts[HOURS - 1 - hour] ?? 0);

const history = (init: MessageInitShape<typeof ActivitySchema>) =>
  historyOf(create(ActivitySchema, { name: 'activity', startTime: timestampFromMs(START), ...init }), NOW);

const changesAt = (id: string, hoursAgo: number, counts: { confirmed?: number; broken?: number }) => ({
  watch: `watches/${id}`,
  hours: [
    {
      hourOffset: HOURS - 1 - hoursAgo,
      confirmedChangeCount: counts.confirmed ?? 0,
      failedCheckCount: counts.broken ?? 0,
      brokenCheckCount: counts.broken ?? 0,
    },
  ],
});

describe('the days', () => {
  it("are the owner's own: an hour before local midnight belongs to yesterday", () => {
    const days = dayStarts(NOW);
    expect(days).toHaveLength(DAYS);
    expect(new Date(days.at(-1) ?? 0).toISOString()).toBe('2026-09-30T16:00:00.000Z');
    const result = history({ watches: [changesAt('a', 16, { confirmed: 2 }), changesAt('b', 17, { confirmed: 1 })] });
    expect(daysOf(result, 'a')[TODAY]?.changed).toBe(2);
    expect(daysOf(result, 'b')[TODAY]?.changed).toBe(0);
    expect(daysOf(result, 'b')[TODAY - 1]?.changed).toBe(1);
    expect(dayTotals(result).map((count) => count.changed)).toEqual([...days.slice(2).map(() => 0), 1, 2]);
    expect(daysOf(result, 'quiet').every((count) => count.changed === 0)).toBe(true);
    expect(dayOf(days, (days[0] ?? 0) - 1)).toBe(-1);
  });

  it('leave the days before the checks were counted empty, never 0', () => {
    const result = history({
      recordStartTime: timestampFromMs(NOW - 30 * HOUR),
      reads: [
        {
          method: ReadActivity_Method.DIRECT,
          checkCounts: hourly({ 0: 3, 20: 5 }),
          failedCheckCounts: hourly({ 20: 1 }),
          answerCounts: hourly({ 0: 3, 20: 4 }),
          answerDurationMs: hourly({ 0: 600, 20: 2_000 }),
        },
      ],
    });
    expect(result.countedFrom).toBe(TODAY - 1);
    expect(checkTotals(result, 'checks').slice(-3)).toEqual([null, 5, 3]);
    expect(checkTotals(result, 'failed').slice(-3)).toEqual([null, 1, 0]);
    const [direct] = result.reads;
    if (direct === undefined) throw new Error('no reads');
    expect(averageSeconds(direct, TODAY)).toBeCloseTo(0.2);
    expect(averageSeconds(direct, TODAY - 1, TODAY)).toBeCloseTo(2.6 / 7);
    expect(averageSeconds(direct, 0)).toBeNull();
    // Nothing counted at all: every day is a gap.
    expect(checkTotals(history({ reads: [] }), 'checks').every((count) => count === null)).toBe(true);
  });
});

it('draws the watches that changed last first, then quiet ones, the paused at the end', () => {
  const watches = [
    watch('paused', { state: Watch_State.PAUSED }),
    watch('quiet'),
    watch('old'),
    watch('busy'),
    watch('once'),
    watch('broken'),
  ];
  const result = history({
    watches: [
      changesAt('old', 20 * 24, { confirmed: 9 }),
      changesAt('busy', 1, { confirmed: 4 }),
      changesAt('once', 1, { confirmed: 1 }),
      changesAt('broken', 40, { broken: 3 }),
    ],
  });
  const names = (limit: number, from = 0) =>
    chartWatches(result, watches, limit, from).map((each) => each.name.slice('watches/'.length));
  expect(names(9)).toEqual(['busy', 'once', 'broken', 'old', 'quiet', 'paused']);
  expect(names(3)).toEqual(['busy', 'once', 'broken']);
  // Two weeks on a phone: what changed before them counts as quiet.
  expect(names(9, DAYS - 14)).toEqual(['busy', 'once', 'broken', 'quiet', 'old', 'paused']);
});

it('tells how often and which way a page is read', () => {
  const byBrowser = { health: { browserRead: true } };
  const picture = { block: { kind: BlockSource_Kind.PICTURE } };
  const watches = [
    watch('a'),
    watch('b', { checkIntervalMinutes: 60 }),
    watch('c', { fetcher: Watch_Fetcher.BROWSER, ...byBrowser }),
    watch('d', { checkIntervalMinutes: 60, source: { json: { path: 'items' } } }),
    watch('e', { state: Watch_State.PAUSED }),
    // A block that only the browser sees is asked for every hour, and read every six.
    watch('f', { checkIntervalMinutes: 60, source: picture, ...byBrowser }),
  ];
  expect(intervalCounts(watches)).toEqual([
    [60, 2],
    [360, 2],
    [1440, 1],
  ]);
  expect([...watches.slice(1, 4), ...watches.slice(5)].map(methodOf)).toEqual([
    ReadActivity_Method.DIRECT,
    ReadActivity_Method.BROWSER,
    ReadActivity_Method.API,
    ReadActivity_Method.BROWSER,
  ]);
});

describe('the changes by the hour', () => {
  const init = {
    name: 'activity',
    startTime: timestampFromMs(START),
    watches: [changesAt('kettle', 0, { confirmed: 2 }), changesAt('news', 20, { confirmed: 1 })],
  };

  it('run from the first midnight to the end of today, empty where the hour has not come', () => {
    const hours = changeHours(create(ActivitySchema, init), dayStarts(NOW), NOW);
    expect(hours.at).toHaveLength(DAYS * 24);
    expect(hours.at[0]).toBe(dayStarts(NOW)[0]);
    expect(hours.to).toBe((dayStarts(NOW)[TODAY] ?? 0) + 24 * HOUR);
    // 16:00 is the running hour.
    expect(hours.changed.slice(-8)).toEqual([2, ...Array.from({ length: 7 }, () => null)]);
  });

  it('are counted within a time, its end not in it', () => {
    const hours = changeHours(create(ActivitySchema, init), dayStarts(NOW), NOW);
    expect(changesWithin(hours, [NOW - 20 * HOUR, NOW])).toEqual({ changed: 1, filtered: 0 });
    expect(changesWithin(hours, [NOW - 20 * HOUR, NOW + HOUR])).toEqual({ changed: 3, filtered: 0 });
  });
});

/**
 * The hourly focus as local days (activity.ts): days that start at the browser's midnight, a clock change's skipped and
 * repeated hour, hours nobody knows as null, devices of one name together, the sites of some days, and one visit a page.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { ActivitySchema, type Activity } from '@ziyixi/proto/recall/ui/v1/activity_pb';
import { afterEach, describe, expect, it } from 'vitest';
import {
  countedFrom,
  dailySeconds,
  daySeconds,
  historyOf,
  historyStart,
  hourlySeconds,
  recentPages,
  siteSeconds,
} from './activity.ts';
import { at, HOUR, NOW, visit } from './test/fakeServer.ts';

const zone = process.env.TZ;
afterEach(() => {
  process.env.TZ = zone;
});

/** An answer for `now` with these seconds at these local instants. */
function answer(now: number, focus: readonly (readonly [number, number])[], since: number | null = null): Activity {
  const start = historyStart(now);
  const focusSeconds = Array.from({ length: Math.ceil((now - start) / HOUR) }, () => 0);
  for (const [instant, seconds] of focus) focusSeconds[Math.floor((instant - start) / HOUR)] = seconds;
  return create(ActivitySchema, {
    name: 'activity',
    startTime: timestampFromMs(start),
    ...(since === null ? {} : { recordStartTime: timestampFromMs(since) }),
    focusSeconds,
  });
}

describe('days and hours', () => {
  it('adds the hours up to local days, two weeks of them', () => {
    const history = historyOf(
      answer(
        NOW,
        [
          [at('2026-10-09 00:10'), 60],
          [at('2026-10-08 23:10'), 600],
        ],
        1,
      ),
      NOW,
    );
    expect(history.days).toHaveLength(14);
    expect(history.days[0]).toBe('2026-09-26');
    expect(dailySeconds(history).slice(-3)).toEqual([0, 600, 60]);
    expect(hourlySeconds(history, '2026-10-08')[23]).toBe(600);
    // 14:30 now: the hours after it are not empty but unknown.
    expect(hourlySeconds(history, '2026-10-09').slice(13, 16)).toEqual([0, 0, null]);
  });

  it('knows nothing before the first visit', () => {
    const since = at('2026-10-07 15:20');
    const history = historyOf(answer(NOW, [[since, 300]], since), NOW);
    expect(dailySeconds(history).slice(-4)).toEqual([null, 300, 0, 0]);
    expect(hourlySeconds(history, '2026-10-07').slice(14, 17)).toEqual([null, 300, 0]);
    expect(countedFrom(history)).toBe('2026-10-07');
    const never = historyOf(answer(NOW, []), NOW);
    expect(daySeconds(never, '2026-10-09')).toBeNull();
    expect(countedFrom(never)).toBeNull();
  });

  it('keeps the hours of a clock change apart', () => {
    process.env.TZ = 'America/Los_Angeles';
    // 02:00 to 03:00 does not exist on 8 March 2026; 01:00 to 02:00 comes twice on 1 November.
    const spring = Date.parse('2026-03-08T20:00:00-07:00');
    const early = historyOf(answer(spring, [[Date.parse('2026-03-08T03:10:00-07:00'), 120]], 1), spring);
    expect(hourlySeconds(early, '2026-03-08').slice(1, 5)).toEqual([0, 0, 120, 0]);
    const autumn = Date.parse('2026-11-01T20:00:00-08:00');
    const twice = [
      [Date.parse('2026-11-01T01:10:00-07:00'), 100],
      [Date.parse('2026-11-01T01:10:00-08:00'), 10],
      [Date.parse('2026-11-01T19:10:00-08:00'), 5],
    ] as const;
    const late = historyOf(answer(autumn, twice, 1), autumn);
    expect(hourlySeconds(late, '2026-11-01').slice(0, 3)).toEqual([0, 110, 0]);
    expect(daySeconds(late, '2026-11-01')).toBe(115);
  });
});

describe('devices, sites and pages', () => {
  it('puts devices of one name together, and adds sites up over some days', () => {
    const activity = answer(NOW, [], 1);
    const none = activity.focusSeconds.map(() => 0);
    const last = none.length - 1;
    activity.devices = [
      { deviceLabel: 'MacBook', focusSeconds: none.with(last, 60) },
      { deviceLabel: 'iPhone', focusSeconds: none.with(last, 30) },
      { deviceLabel: 'MacBook', focusSeconds: none.with(last, 5) },
    ].map((each, i) => ({ $typeName: 'recall.ui.v1.DeviceActivity', deviceId: String(i), ...each }));
    activity.sites = [
      { site: 'a.example', hours: [[last - 24 * 8, 900] as const, [last, 10] as const] },
      { site: 'b.example', hours: [[last - 24, 40] as const] },
    ].map(({ site, hours }) => ({
      $typeName: 'recall.ui.v1.SiteActivity',
      site,
      hours: hours.map(([hourOffset, focusSeconds]) => ({
        $typeName: 'recall.ui.v1.FocusHour',
        hourOffset,
        focusSeconds,
      })),
    }));
    const history = historyOf(activity, NOW);
    expect(history.devices.map(({ name, seconds }) => [name, seconds.at(-1)])).toEqual([
      ['MacBook', 65],
      ['iPhone', 30],
    ]);
    expect(siteSeconds(history, history.days.slice(-7))).toEqual([
      { site: 'b.example', seconds: 40 },
      { site: 'a.example', seconds: 10 },
    ]);
    expect(siteSeconds(history, history.days)[0]).toEqual({ site: 'a.example', seconds: 910 });
  });

  it('lists a page once, by its latest visit', () => {
    const activity = answer(NOW, [], 1);
    activity.recentVisits = [
      visit('guide', [['10:00', '10:10']], { title: 'later' }),
      visit('news', [['09:30', '09:40']]),
      visit('guide', [['09:00', '09:10']], { title: 'earlier' }),
    ];
    expect(recentPages(historyOf(activity, NOW), 4).map((each) => each.title)).toEqual(['later', '页面 news']);
  });
});

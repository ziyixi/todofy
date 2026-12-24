import { describe, expect, it } from 'vitest';
import { NOW } from '../test/fixtures';
import { releaseHistory } from '../test/overview-fixtures';
import { MAIN } from '../test/releases-fixtures';
import { lastDays } from './overview';
import { leads, median, medianPerDay, minutes, perDay, releases } from './release-history';

const history = releaseHistory();
const days = lastDays(NOW);
const on = (label: string): number => days.findIndex((day) => day.label === label);

describe('the releases', () => {
  it('stand by the time each unit went live, with its commit', () => {
    expect(releases(history).map(({ unit, attempt }) => [unit, attempt])).toEqual([
      ['mail-hero', 1],
      ['watch', 2],
      ['mail-hero', 1],
      ['tasks', 1],
    ]);
    expect(releases(history).at(-1)?.commit.source).toBe(MAIN);
  });

  it('are counted by the browser’s days; a day before the first record is unknown, not zero', () => {
    const counted = perDay(releases(history), days);
    // 09-29 16:32 UTC is 09-30 in Shanghai.
    expect(counted[on('9/30')]).toBe(2);
    expect(counted[on('9/28')]).toBe(1);
    expect(counted[on('9/25')]).toBe(0);
    expect(counted[on('9/22')]).toBe(1);
    expect(counted[on('9/21')]).toBeNull();
    expect(perDay([], days)).toEqual(days.map(() => null));
  });

  it('of one unit are none, not unknown, on the days the whole record covers', () => {
    const all = releases(history);
    const watch = perDay(
      all.filter(({ unit }) => unit === 'watch'),
      days,
      all,
    );
    expect(watch[on('9/28')]).toBe(1);
    expect([watch[on('9/22')], watch[on('9/27')], watch[on('9/30')]]).toEqual([0, 0, 0]);
    expect(watch[on('9/21')]).toBeNull();
  });
});

describe('the way to production', () => {
  it('runs from the merge to the first unit live, and leaves out a commit whose merge is not known', () => {
    expect(leads(history).map(({ total, checks }) => [total, checks])).toEqual([
      [12, 8],
      [40, 10],
    ]);
  });

  it('leaves out what went live before the days shown, which the record still holds', () => {
    const [today] = history.commits;
    const live = (at: string) => ({ ...today!, units: [{ unit: 'tasks', live_at: at, attempt: 1 }] });
    // The fourteen days begin on 9/17 in Shanghai, 9/16 16:00 UTC.
    const commits = [
      { ...live('2026-09-16T16:00:00.000Z'), merged_at: '2026-09-16T15:30:00.000Z' },
      { ...live('2026-09-16T15:59:00.000Z'), merged_at: '2026-09-16T10:00:00.000Z' },
    ];
    expect(leads({ ...history, commits }).map(({ total }) => total)).toEqual([30]);
  });

  it('does not give the checks a time when the run released before it ended', () => {
    const [today] = history.commits;
    const own = { ...today!, checked_at: '2026-09-29T16:50:00.000Z' };
    expect(leads({ ...history, commits: [own] })).toMatchObject([{ total: 12, checks: null }]);
  });

  it('is told by its median', () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 9])).toBe(5);
    expect(median([5, 1, 9, 3])).toBe(4);
    const perDayTotal = medianPerDay(leads(history), days, (lead) => lead.total);
    expect(perDayTotal[on('9/30')]).toBe(12);
    expect(perDayTotal[on('9/29')]).toBeNull();
    expect(perDayTotal[on('9/28')]).toBe(40);
  });

  it('reads in minutes and hours', () => {
    expect([0.2, 11, 59.6, 65, 120].map(minutes)).toEqual(['1 分钟', '11 分钟', '1 小时', '1 小时 5 分', '2 小时']);
  });
});

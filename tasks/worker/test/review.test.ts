import { expect, test } from 'vitest';
import { isoWeek, weekMonday } from '../src/review.ts';

test('ISO weeks and their Mondays, across year ends', () => {
  const cases: [string, string, string][] = [
    ['2026-10-21', '2026-W43', '2026-10-19'],
    ['2026-10-25', '2026-W43', '2026-10-19'],
    ['2026-01-01', '2026-W01', '2025-12-29'],
    ['2027-01-01', '2026-W53', '2026-12-28'],
    ['2021-01-03', '2020-W53', '2020-12-28'],
  ];
  for (const [day, week, monday] of cases) {
    expect(isoWeek(day), day).toBe(week);
    expect(weekMonday(week), week).toBe(monday);
  }
});

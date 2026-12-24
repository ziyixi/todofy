import { NOW } from '../test/fixtures';
import { REMINDERS, sortedSchedulesView } from '../test/records-fixtures';
import { byRhythm, isRhythm, rhythmOf, weekdaysOf } from './rhythms';

describe('how often a task comes', () => {
  it.each([
    ['30 7 * * *', 'daily'],
    ['0 9,21 * * *', 'daily'],
    ['0 9 */2 * *', 'daily'],
    ['0 9 ? * *', 'daily'],
    ['0 9 * * ?', 'daily'],
    ['0 9 */1 * */1', 'daily'],
    ['0 9 * * 1-5', 'daily'],
    ['0 9 * * MON-FRI', 'daily'],
    ['0 9 * * 3', 'weekly'],
    ['0 9 * * 1,4', 'weekly'],
    ['0 9 * * */2', 'weekly'],
    ['0 9 * * 1#2', 'monthly'],
    ['0 9 * * 5L', 'monthly'],
    ['0 9 1 * *', 'monthly'],
    ['0 9 1,15 * *', 'monthly'],
    ['0 9 */14 * *', 'monthly'],
    ['0 9 L * *', 'monthly'],
    ['0 9 1 3 *', 'yearly'],
    ['0 9 1 1,7 *', 'yearly'],
  ] as const)('reads %s as %s', (cron, rhythm) => {
    expect(rhythmOf({ cron })).toBe(rhythm);
  });

  it('keeps a reminder apart, though its cron looks like a yearly task', () => {
    expect(rhythmOf({ cron: '0 9 27 12 *', once_at: '2026-12-27T17:00:00.000Z' })).toBe('once');
  });

  it('knows the weekdays of a list, a range, a range over the weekend and names', () => {
    expect(weekdaysOf('1,4')).toEqual([1, 4]);
    expect(weekdaysOf('1-5')).toEqual([1, 2, 3, 4, 5]);
    expect(weekdaysOf('6-0')).toEqual([0, 6]);
    expect(weekdaysOf('5-7')).toEqual([0, 5, 6]);
    expect(weekdaysOf('0-7')).toHaveLength(7);
    expect(weekdaysOf('7')).toEqual([0]);
    expect(weekdaysOf('Mon,sat')).toEqual([1, 6]);
    expect(weekdaysOf('1-5/2')).toBeNull();
    expect(weekdaysOf('1-3-5')).toBeNull();
  });

  it('puts every category in its place, and what comes next first inside one', () => {
    const { tasks } = sortedSchedulesView(NOW.valueOf()).registry;
    const sorted = byRhythm(tasks.toReversed());
    expect([...new Set(sorted.map(rhythmOf))]).toEqual(['daily', 'weekly', 'monthly', 'yearly', 'once']);
    expect(sorted.filter((task) => rhythmOf(task) === 'weekly').map((task) => task.task)).toEqual([
      'midweek',
      'weekly',
    ]);
    expect(sorted.filter((task) => rhythmOf(task) === 'once')).toHaveLength(REMINDERS.length);
  });

  it('takes only its own words from an address', () => {
    expect(isRhythm('once')).toBe(true);
    expect(isRhythm('hourly')).toBe(false);
    expect(isRhythm(undefined)).toBe(false);
  });
});

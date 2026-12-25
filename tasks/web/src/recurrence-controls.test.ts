import { expect, it } from 'vitest';
import { firstOccurrence, readRepeat, repeatLabel, writeRepeat } from './recurrence-controls';

it('keeps completion-based imported rules and monthly February behavior', () => {
  expect(readRepeat('every day', '2026-10-18').afterCompletion).toBe(true);
  const monthly = readRepeat('every 30th', '2026-01-30');
  expect(writeRepeat(monthly)).toBe('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=30,-1;BYSETPOS=1');
});
it('represents weekly multi-day rules without free text', () => {
  const value = readRepeat('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR', '2026-10-18');
  expect(value.days).toEqual(['MO', 'FR']);
  expect(writeRepeat(value)).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR');
});
it('edits nth weekday monthly rules natively and preserves only truly unsupported RRULEs', () => {
  const nth = 'RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1';
  expect(writeRepeat(readRepeat(nth, '2026-10-18'))).toBe('RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=+1MO');
  expect(repeatLabel(nth)).toBe('Monthly · 1st Mon');
  const unsupported = 'RRULE:FREQ=YEARLY;BYWEEKNO=1';
  expect(writeRepeat(readRepeat(unsupported, '2026-10-18'))).toBe(unsupported);
  expect(repeatLabel(unsupported)).toBe('Custom repeat');
});

it('retains a yearly calendar month even when the current task date was moved', () => {
  const value = readRepeat('RRULE:FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=6', '2026-01-02');
  expect(writeRepeat({ ...value, interval: 2 })).toBe('RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=4;BYMONTHDAY=6');
  expect(readRepeat('every 6th April', '2026-01-02').month).toBe(4);
});

it('summarizes rules in words, including the month-end rule the Worker stores', () => {
  expect(repeatLabel('')).toBe('Repeat');
  expect(repeatLabel('every Tuesday')).toBe('Weekly');
  expect(repeatLabel('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR')).toBe('Every 2 weeks');
  expect(repeatLabel('every! 2 weeks')).toBe('Every 2 weeks · after completion');
  expect(repeatLabel('every month')).toBe('Monthly');
  expect(repeatLabel('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31,-1;BYSETPOS=1')).toBe(
    'Monthly on the 31st (or last day)',
  );
  expect(repeatLabel('RRULE:FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=30,-1;BYSETPOS=1')).toBe(
    'Every 3 months on the 30th (or last day)',
  );
  expect(repeatLabel('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5,-1;BYSETPOS=1')).toBe('Monthly');
  expect(repeatLabel('RRULE:FREQ=MONTHLY;BYMONTHDAY=-1')).toBe('Monthly on the last day');
  expect(repeatLabel('RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1')).toBe('Monthly · 1st Mon');
  expect(repeatLabel('RRULE:FREQ=YEARLY;BYWEEKNO=1')).toBe('Custom repeat');
  expect(repeatLabel('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')).toBe('Weekdays');
});

it('computes the first matching occurrence on or after a reference date', () => {
  expect(firstOccurrence('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', '2026-12-12')).toBe('2026-12-14');
  expect(firstOccurrence('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=5,-1;BYSETPOS=1', '2026-12-12')).toBe('2027-01-05');
  expect(firstOccurrence('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1', '2026-12-12')).toBe('2026-12-31');
});

it('edits a clamped Feb 29 yearly rule as yearly and keeps its last-day fallback', () => {
  const rule = 'RRULE:FREQ=YEARLY;INTERVAL=1;BYMONTH=2;BYMONTHDAY=29,-1;BYSETPOS=1';
  const value = readRepeat(rule, '2028-02-29');
  expect([value.frequency, value.month, value.monthDay]).toEqual(['yearly', 2, 29]);
  expect(writeRepeat(value)).toBe(rule);
  expect(repeatLabel(rule)).toBe('Yearly');
  expect(readRepeat('RRULE:FREQ=YEARLY;BYWEEKNO=1', '2028-02-05').preserved).toBeTruthy();
});

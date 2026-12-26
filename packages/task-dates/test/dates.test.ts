import { expect, test } from 'vitest';
import {
  TaskDateError,
  addDays,
  advanceOccurrence,
  clampMonthEnd,
  daysBetween,
  firstOccurrence,
  localDate,
  localSchedulePreview,
  nextOccurrence,
  nextOccurrencePreview,
  previewDate,
  readRepeat,
  recurrenceAnchor,
  withoutRepeatEnd,
  recurrenceRule,
  repeatLabel,
  supportsAfterCompletion,
  validDate,
  validTimezone,
  writeRepeat,
  zonedInstant,
} from '../src/index.ts';

test('plain dates remain calendar dates and timed input resolves the account timezone', () => {
  expect(previewDate('tomorrow', '2026-10-17', 'America/Los_Angeles')).toEqual({
    dueDate: '2026-10-18',
    dueDatetime: '',
    dueTimezone: '',
    recurrence: '',
  });
  expect(previewDate('tomorrow at 9am', '2026-10-17', 'America/Los_Angeles').dueDatetime).toBe(
    '2026-10-18T16:00:00.000Z',
  );
  expect(validDate('2026-02-30')).toBe(false);
  expect(() => previewDate('meeting Friday plus nonsense', '2026-10-17', 'UTC')).toThrow();
});
test('text that counts from this moment uses the clock, on the reference day only', () => {
  const now = Date.parse('2026-12-22T23:00:30Z'); // 15:00:30 in Los Angeles.
  const at = (text: string, day = '2026-12-22', clock: number | undefined = now) =>
    previewDate(text, day, 'America/Los_Angeles', clock);
  expect(at('in 2 hours')).toEqual({
    dueDate: '2026-12-22',
    dueDatetime: '2026-12-23T01:00:00.000Z',
    dueTimezone: 'America/Los_Angeles',
    recurrence: '',
  });
  expect(at('in 30 minutes').dueDatetime).toBe('2026-12-22T23:30:00.000Z');
  expect(at('now').dueDatetime).toBe('2026-12-22T23:00:00.000Z');
  // Late in the evening it lands on the next day.
  const late = Date.parse('2026-12-23T07:00:00Z');
  expect(at('in 2 hours', '2026-12-22', late)).toMatchObject({
    dueDate: '2026-12-23',
    dueDatetime: '2026-12-23T09:00:00.000Z',
  });
  // Any other text reads the same at every hour of the day.
  expect(at('9am').dueDatetime).toBe('2026-12-22T17:00:00.000Z');
  expect(at('in 2 days')).toMatchObject({ dueDate: '2026-12-24', dueDatetime: '' });
  expect(at('in 2 days at 5pm').dueDatetime).toBe('2026-12-25T01:00:00.000Z');
  // Another day, or no clock, has no moment to count from.
  expect(() => at('in 2 hours', '2026-12-30')).toThrow('This text counts from the current time');
  expect(() => previewDate('in 2 hours', '2026-12-22', 'UTC')).toThrow('This text counts from the current time');
});
test('scheduled and completion-anchored intervals differ when completed late', () => {
  const base = {
    dueDate: '2026-10-01',
    dueDatetime: '',
    dueTimezone: '',
    recurrence: 'every 2 weeks',
  };
  const now = Date.parse('2026-10-20T12:00:00Z');
  expect(nextOccurrence(base, now, 'UTC').dueDate).toBe('2026-10-29');
  expect(nextOccurrence({ ...base, recurrence: 'every! 2 weeks' }, now, 'UTC').dueDate).toBe('2026-11-03');
});
test('timed weekly recurrence retains local clock across daylight saving', () => {
  const next = nextOccurrence(
    {
      dueDate: '2026-10-27',
      dueDatetime: '2026-10-27T16:00:00.000Z',
      dueTimezone: 'America/Los_Angeles',
      recurrence: 'every Tue',
    },
    Date.parse('2026-10-27T18:00:00Z'),
    'UTC',
  );
  expect(next.dueDate).toBe('2026-11-03');
  expect(next.dueDatetime).toBe('2026-11-03T17:00:00.000Z');
});
test('unsupported or unbounded recurrence is rejected rather than silently weakened', () => {
  expect(() => recurrenceRule('every moon phase', '2026-10-17')).toThrow(TaskDateError);
  expect(() => recurrenceRule('RRULE:FREQ=SECONDLY', '2026-10-17')).toThrow(TaskDateError);
  expect(() => recurrenceRule('every 0 days', '2026-10-17')).toThrow(TaskDateError);
  expect(() => recurrenceRule('every 366 days', '2026-10-17')).toThrow('Recurrence interval out of range');
  expect(() => recurrenceRule('every! Mon', '2026-10-17')).toThrow('Completion-based weekday rules are not supported');
  expect(() => recurrenceRule('every! 30th', '2026-10-17')).toThrow(
    'Completion-based calendar dates are not supported',
  );
  expect(() => recurrenceRule('every! 1st Jan', '2026-10-17')).toThrow(
    'Completion-based calendar dates are not supported',
  );
  expect(() => recurrenceRule('every 31st Feb', '2026-10-17')).toThrow('Invalid annual calendar date');
  expect(() => recurrenceRule('every 32nd Jan', '2026-10-17')).toThrow('Invalid annual calendar date');
  expect(() => recurrenceRule('every 32nd', '2026-10-17')).toThrow(
    'Unsupported recurrence; choose an explicit supported rule',
  );
  for (const rrule of [
    'RRULE:FREQ=DAILY;COUNT=0',
    'RRULE:FREQ=DAILY;COUNT=1000',
    'RRULE:FREQ=DAILY;COUNT=5;UNTIL=20270101',
    'RRULE:FREQ=DAILY;UNTIL=20270101T000000Z',
    'RRULE:FREQ=DAILY;UNTIL=20270230',
    'RRULE:FREQ=DAILY;BYHOUR=9',
    'RRULE:FREQ=DAILY;BYMINUTE=30',
    'RRULE:FREQ=DAILY;BYSECOND=0',
  ]) {
    expect(() => recurrenceRule(rrule, '2026-10-17'), rrule).toThrow('Unsupported recurrence rule');
  }
  const explicitRrule = recurrenceRule('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR', '2026-10-17');
  expect(explicitRrule.afterCompletion).toBe(false);
  expect(explicitRrule.rule.toString()).toContain('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR');
});

test('every weekday and every workday schedule Monday through Friday', () => {
  for (const phrase of ['every weekday', 'every workday']) {
    const parsed = recurrenceRule(phrase, '2026-10-17');
    expect(parsed.afterCompletion).toBe(false);
    expect(parsed.rule.toString()).toContain('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    const saturdayPreview = previewDate(phrase, '2026-10-17', 'UTC');
    expect(saturdayPreview.dueDate).toBe('2026-10-19');
    expect(
      nextOccurrence(
        { dueDate: '2026-10-16', dueDatetime: '', dueTimezone: '', recurrence: phrase },
        Date.parse('2026-10-16T12:00:00Z'),
        'UTC',
      ).dueDate,
    ).toBe('2026-10-19');
  }
});

test('validTimezone, localDate, addDays, and zonedInstant DST transition validation', () => {
  expect(validTimezone('UTC')).toBe(true);
  expect(validTimezone('America/New_York')).toBe(true);
  expect(validTimezone('')).toBe(false);
  expect(validTimezone('Not/A_Timezone')).toBe(false);

  expect(localDate(Date.parse('2026-10-18T03:30:00Z'), 'America/Los_Angeles')).toBe('2026-10-17');
  expect(() => localDate(Date.parse('2026-10-18T03:30:00Z'), 'Invalid/Zone')).toThrow('Unsupported timezone');

  expect(addDays('2026-02-27', 3)).toBe('2026-03-02');
  expect(addDays('2026-03-02', -3)).toBe('2026-02-27');
  expect(() => addDays('2026-02-30', 1)).toThrow('Invalid date');

  // Spring-forward nonexistent wall time in America/Los_Angeles (2026-03-08 02:30 does not exist)
  expect(() => zonedInstant('2026-03-08T02:30:00', 'America/Los_Angeles')).toThrow(
    'This local time does not exist in the selected timezone',
  );
  expect(() => zonedInstant('not-a-wall-time', 'UTC')).toThrow('Invalid local date-time');
  expect(() => zonedInstant('2026-02-30T10:00:00', 'UTC')).toThrow('Invalid local date-time');
  expect(() => zonedInstant('2026-10-17T10:00:00', 'Invalid/Zone')).toThrow('Invalid local date-time');
  expect(zonedInstant('2026-03-08T03:30:00', 'America/Los_Angeles')).toBe('2026-03-08T10:30:00.000Z');
});

test('every week follows completion day while named weekdays remain fixed', () => {
  const base = { dueDate: '2026-10-19', dueDatetime: '', dueTimezone: '', recurrence: 'every week' };
  expect(nextOccurrence(base, Date.parse('2026-10-20T12:00:00Z'), 'UTC').dueDate).toBe('2026-10-27');
  expect(nextOccurrence({ ...base, recurrence: 'every Mon' }, Date.parse('2026-10-20T12:00:00Z'), 'UTC').dueDate).toBe(
    '2026-10-26',
  );
});

test('annual ordinal dates preview and return to the fixed calendar date after completion', () => {
  const preview = previewDate('every 1st Jan', '2026-10-17', 'UTC');
  expect(preview.dueDate).toBe('2027-01-01');
  expect(preview.recurrence).toBe('every 1st Jan');
  expect(nextOccurrence(preview, Date.parse('2027-01-03T12:00:00Z'), 'UTC').dueDate).toBe('2028-01-01');
});

test('a named weekday anchors a biweekly schedule rather than the day it was entered', () => {
  const preview = previewDate('every 2 weeks Tue', '2026-10-17', 'UTC');
  expect(preview.dueDate).toBe('2026-10-20');
  expect(nextOccurrence(preview, Date.parse('2026-10-20T12:00:00Z'), 'UTC').dueDate).toBe('2026-11-03');
  expect(nextOccurrence(preview, Date.parse('2026-10-22T12:00:00Z'), 'UTC').dueDate).toBe('2026-11-03');
  expect(nextOccurrence(preview, Date.parse('2026-11-04T12:00:00Z'), 'UTC').dueDate).toBe('2026-11-17');
});

test('the 30th clamps to February month-end and then returns to March 30', () => {
  expect(previewDate('every 30th', '2027-02-01', 'UTC').dueDate).toBe('2027-02-28');
  for (const [year, february] of [
    [2027, '2027-02-28'],
    [2028, '2028-02-29'],
  ] as const) {
    const january = previewDate('every 30th', `${year}-01-30`, 'UTC');
    expect(january.dueDate).toBe(`${year}-01-30`);
    const next = nextOccurrence(january, Date.parse(`${year}-01-30T12:00:00Z`), 'UTC');
    expect(next.dueDate).toBe(february);
    expect(nextOccurrence(next, Date.parse(`${february}T12:00:00Z`), 'UTC').dueDate).toBe(`${year}-03-30`);
    expect(nextOccurrence(january, Date.parse(`${year}-03-01T12:00:00Z`), 'UTC').dueDate).toBe(`${year}-03-30`);
  }
});

/** Completes each occurrence on its due day and lists the dates it advances to. */
function occurrences(recurrence: string, dueDate: string, count: number): string[] {
  const dates: string[] = [];
  let current = { dueDate, dueDatetime: '', dueTimezone: '', recurrence: clampMonthEnd(recurrence, dueDate) };
  for (let index = 0; index < count; index++) {
    current = nextOccurrence(current, Date.parse(`${current.dueDate}T12:00:00Z`), 'UTC');
    dates.push(current.dueDate);
  }
  return dates;
}

test('month-end interval rules keep the last day instead of skipping short months', () => {
  expect(clampMonthEnd('every month', '2026-01-31')).toBe('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31,-1;BYSETPOS=1');
  expect(occurrences('every month', '2026-01-31', 2)).toEqual(['2026-02-28', '2026-03-31']);
  expect(occurrences('Monthly', '2026-01-31', 1)).toEqual(['2026-02-28']);
  expect(occurrences('every 3 months', '2026-11-30', 2)).toEqual(['2027-02-28', '2027-05-30']);
  expect(occurrences('quarterly', '2026-11-30', 1)).toEqual(['2027-02-28']);
  expect(occurrences('every year', '2028-02-29', 4)).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  expect(occurrences('yearly', '2028-02-29', 1)).toEqual(['2029-02-28']);
});

test('a month-end interval rule with an end, or written as a bare RRULE, returns to its day too', () => {
  const months = ['2026-02-28', '2026-03-31', '2026-04-30'];
  const years = ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29'];
  for (const rule of [
    'every month for 5 times',
    'monthly until 2026-12-31',
    'RRULE:FREQ=MONTHLY',
    'RRULE:FREQ=MONTHLY;COUNT=5',
    'rrule:freq=monthly;until=20261231',
  ])
    expect(occurrences(rule, '2026-01-31', 3), rule).toEqual(months);
  for (const rule of ['every year for 6 times', 'RRULE:FREQ=YEARLY', 'RRULE:FREQ=YEARLY;BYMONTH=2;COUNT=6'])
    expect(occurrences(rule, '2028-02-29', 4), rule).toEqual(years);
  expect(occurrences('every 3 months for 4 times', '2026-11-30', 2)).toEqual(['2027-02-28', '2027-05-30']);
  expect(clampMonthEnd('every month for 5 times', '2026-01-31')).toBe(
    'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31,-1;BYSETPOS=1;COUNT=5',
  );
  expect(clampMonthEnd('every month for 5 times', '2026-01-28')).toBe('every month for 5 times');
  expect(clampMonthEnd('every! month for 5 times', '2026-01-31')).toBe('every! month for 5 times');
});

test('a yearly rule without a month counts its days through the whole year (RFC 5545)', () => {
  const next = (recurrence: string) =>
    nextOccurrence(
      { dueDate: '2026-06-10', dueDatetime: '', dueTimezone: '', recurrence },
      Date.parse('2026-06-10T12:00:00Z'),
      'UTC',
    ).dueDate;
  expect(next('RRULE:FREQ=YEARLY;BYDAY=1MO')).toBe('2027-01-04');
  expect(next('RRULE:FREQ=YEARLY;BYDAY=-1FR')).toBe('2026-12-25');
  expect(next('RRULE:FREQ=YEARLY;BYMONTHDAY=15')).toBe('2026-06-15');
  expect(next('RRULE:FREQ=YEARLY;BYMONTH=9;BYDAY=1MO')).toBe('2026-09-07');
});

test('rules that differ only in their end are the same without it', () => {
  expect(withoutRepeatEnd('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR;COUNT=5')).toBe(
    'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR',
  );
  expect(withoutRepeatEnd('RRULE:FREQ=MONTHLY;UNTIL=20271231;BYMONTHDAY=1')).toBe('RRULE:FREQ=MONTHLY;BYMONTHDAY=1');
  expect(withoutRepeatEnd('every 2 weeks Tue for 1 time')).toBe('every 2 weeks Tue');
  expect(withoutRepeatEnd('every 2 weeks Tue until 2027-01-31')).toBe('every 2 weeks Tue');
  expect(withoutRepeatEnd('every 2 weeks Tue')).toBe('every 2 weeks Tue');
});

test('a completion-based month or year takes the last day of a shorter month instead of skipping it', () => {
  const next = (recurrence: string, done: string) =>
    nextOccurrence(
      { dueDate: '2026-08-10', dueDatetime: '', dueTimezone: '', recurrence },
      Date.parse(`${done}T12:00:00Z`),
      'UTC',
    );
  expect(next('every! 1 month', '2027-01-31')).toMatchObject({ dueDate: '2027-02-28', recurrence: 'every! 1 month' });
  expect(next('every! month', '2027-03-31').dueDate).toBe('2027-04-30');
  expect(next('every! 3 months', '2026-11-30').dueDate).toBe('2027-02-28');
  expect(next('every! 6 months', '2026-08-31').dueDate).toBe('2027-02-28');
  expect(next('every! 1 year', '2028-02-29').dueDate).toBe('2029-02-28');
  expect(next('every! 1 month', '2027-02-28').dueDate).toBe('2027-03-28');
});

test('a moved occurrence keeps the rhythm of a rule that names its days', () => {
  /** The date after an occurrence due `due` that moved to `moved` and was done there. */
  const next = (recurrence: string, due: string, moved: string) =>
    nextOccurrence(
      { dueDate: moved, dueDatetime: '', dueTimezone: '', recurrence },
      Date.parse(`${moved}T12:00:00Z`),
      'UTC',
      recurrenceAnchor(recurrence, due, moved) || moved,
    ).dueDate;
  const quarterly = 'RRULE:FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=30,-1;BYSETPOS=1';
  const fridays = 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR';
  expect(next(quarterly, '2026-10-30', '2026-11-03')).toBe('2027-01-30');
  expect(next(fridays, '2026-10-23', '2026-10-26')).toBe('2026-11-06');
  expect(next('every 2 weeks Tue', '2026-10-20', '2026-10-21')).toBe('2026-11-03');
  expect(next('every 2 weeks Tue', '2026-12-15', '2026-12-18')).toBe('2026-12-29');
  // Pulled into the week before, it does not come back in that week.
  expect(next(fridays, '2026-11-06', '2026-10-29')).toBe('2026-11-06');
  // A day the rule names starts the interval there, as a rule without named days does on any day.
  expect(next(fridays, '2026-10-23', '2026-10-30')).toBe('2026-11-13');
  expect(next('every 2 weeks', '2026-10-23', '2026-10-26')).toBe('2026-11-09');
  expect(recurrenceAnchor('every Fri', '2026-10-23', '2026-10-26')).toBe('');
  expect(recurrenceAnchor('every! 2 weeks', '2026-10-23', '2026-10-26')).toBe('');
  expect(recurrenceAnchor('', '2026-10-23', '2026-10-26')).toBe('');
});

test('other rules and earlier anchor days keep their text', () => {
  expect(clampMonthEnd('every month', '2026-01-28')).toBe('every month');
  expect(clampMonthEnd('every! month', '2026-01-31')).toBe('every! month');
  expect(clampMonthEnd('every week', '2026-01-31')).toBe('every week');
  expect(clampMonthEnd('every 30th', '2026-01-30')).toBe('every 30th');
  expect(clampMonthEnd('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31', '2026-01-31')).toBe(
    'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31',
  );
  expect(clampMonthEnd('every month', '')).toBe('every month');
});

test('days between calendar dates count across months and backwards', () => {
  expect(daysBetween('2026-10-20', '2026-10-27')).toBe(7);
  expect(daysBetween('2026-02-28', '2026-03-01')).toBe(1);
  expect(daysBetween('2026-10-27', '2026-10-20')).toBe(-7);
  expect(() => daysBetween('2026-02-30', '2026-03-01')).toThrow();
});

test('RFC 5545 monthly nth/last weekday, business day, weekend day, and multi-day patterns advance accurately', () => {
  // 1st Saturday every 2 months: Dec 25, 2026 -> Jan 2, 2027 -> Mar 6, 2027 -> May 1, 2027
  const firstSat = 'RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=+1SA';
  expect(firstOccurrence(firstSat, '2026-12-25')).toBe('2027-01-02');
  expect(occurrences(firstSat, '2027-01-02', 2)).toEqual(['2027-03-06', '2027-05-01']);

  // Last Friday monthly
  const lastFri = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=-1FR';
  expect(firstOccurrence(lastFri, '2026-12-26')).toBe('2027-01-29');
  expect(occurrences(lastFri, '2027-01-29', 2)).toEqual(['2027-02-26', '2027-03-26']);

  // First & last business day (weekday)
  const lastBiz = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1';
  expect(firstOccurrence(lastBiz, '2026-02-01')).toBe('2026-02-27'); // Feb 28 2026 is Saturday
  expect(occurrences(lastBiz, '2026-02-27', 2)).toEqual(['2026-03-31', '2026-04-30']);
  const firstBiz = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1';
  expect(firstOccurrence(firstBiz, '2026-02-01')).toBe('2026-02-02'); // Feb 1 2026 is Sunday

  // First & last weekend day
  const firstWknd = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=SA,SU;BYSETPOS=1';
  const lastWknd = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=SA,SU;BYSETPOS=-1';
  expect(firstOccurrence(firstWknd, '2026-12-01')).toBe('2026-12-05');
  expect(firstOccurrence(lastWknd, '2026-12-01')).toBe('2026-12-27');

  // Multi-day 1st and 15th
  const semiMonthly = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15';
  expect(firstOccurrence(semiMonthly, '2026-12-10')).toBe('2026-12-15');
  expect(occurrences(semiMonthly, '2026-12-15', 3)).toEqual(['2027-01-01', '2027-01-15', '2027-02-01']);

  // Fixed calendar-anchor patterns disallow Count from completion
  expect(supportsAfterCompletion(readRepeat(firstSat, '2027-01-02'))).toBe(false);
  expect(supportsAfterCompletion(readRepeat(semiMonthly, '2026-12-15'))).toBe(false);
  expect(
    supportsAfterCompletion(readRepeat('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15,-1;BYSETPOS=1', '2026-12-15')),
  ).toBe(true);
});

test('RFC 5545 yearly multi-month and nth/last weekday/business day patterns advance per selected month', () => {
  const quarterly15 = 'RRULE:FREQ=YEARLY;INTERVAL=1;BYMONTH=1,4,7,10;BYMONTHDAY=15';
  expect(firstOccurrence(quarterly15, '2026-12-20')).toBe('2027-01-15');
  expect(occurrences(quarterly15, '2027-01-15', 4)).toEqual(['2027-04-15', '2027-07-15', '2027-10-15', '2028-01-15']);
  expect(supportsAfterCompletion(readRepeat(quarterly15, '2027-01-15'))).toBe(false);

  // Thanksgiving: 4th Thursday of November
  const thanksgiving = 'RRULE:FREQ=YEARLY;INTERVAL=1;BYMONTH=11;BYDAY=+4TH';
  expect(firstOccurrence(thanksgiving, '2026-11-01')).toBe('2026-11-26');
  expect(occurrences(thanksgiving, '2026-11-26', 2)).toEqual(['2027-11-25', '2028-11-23']);

  // Last business day of Jan, Apr, Jul, Oct (evaluated per selected month!)
  const quarterEndBiz = 'RRULE:FREQ=YEARLY;INTERVAL=1;BYMONTH=1,4,7,10;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1';
  expect(firstOccurrence(quarterEndBiz, '2026-01-01')).toBe('2026-01-30'); // Jan 31 2026 is Sat
  expect(occurrences(quarterEndBiz, '2026-01-30', 3)).toEqual(['2026-04-30', '2026-07-31', '2026-10-30']);
});

test('UNTIL and COUNT end conditions stop cleanly and decrement COUNT on each completion', () => {
  // UNTIL: stops returning occurrences once next date passes UNTIL
  const untilRule = 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15;UNTIL=20270115';
  const step1 = advanceOccurrence(
    { dueDate: '2026-12-15', dueDatetime: '', dueTimezone: '', recurrence: untilRule },
    Date.parse('2026-12-15T12:00:00Z'),
    'UTC',
  );
  expect(step1).toMatchObject({ dueDate: '2027-01-01', recurrence: untilRule });
  if (!step1) throw new Error('Expected step1');
  const step2 = advanceOccurrence(step1, Date.parse('2027-01-01T12:00:00Z'), 'UTC');
  expect(step2).toMatchObject({ dueDate: '2027-01-15', recurrence: untilRule });
  if (!step2) throw new Error('Expected step2');
  const ended = advanceOccurrence(step2, Date.parse('2027-01-15T12:00:00Z'), 'UTC');
  expect(ended).toBeNull();

  // COUNT: decrements COUNT on each completion, returns null on COUNT=1
  const countRule = 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=3';
  const c2 = advanceOccurrence(
    { dueDate: '2027-01-02', dueDatetime: '', dueTimezone: '', recurrence: countRule },
    Date.parse('2027-01-02T12:00:00Z'),
    'UTC',
  );
  expect(c2).toMatchObject({ dueDate: '2027-01-09', recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=2' });
  if (!c2) throw new Error('Expected c2');
  const c1 = advanceOccurrence(c2, Date.parse('2027-01-09T12:00:00Z'), 'UTC');
  expect(c1).toMatchObject({ dueDate: '2027-01-16', recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=1' });
  if (!c1) throw new Error('Expected c1');
  expect(advanceOccurrence(c1, Date.parse('2027-01-16T12:00:00Z'), 'UTC')).toBeNull();

  // Phrase COUNT also decrements cleanly
  const p2 = advanceOccurrence(
    { dueDate: '2027-01-02', dueDatetime: '', dueTimezone: '', recurrence: 'every saturday for 2 times' },
    Date.parse('2027-01-02T12:00:00Z'),
    'UTC',
  );
  expect(p2).toMatchObject({ dueDate: '2027-01-09', recurrence: 'every saturday for 1 time' });
  if (!p2) throw new Error('Expected p2');
  expect(advanceOccurrence(p2, Date.parse('2027-01-09T12:00:00Z'), 'UTC')).toBeNull();
});

test('natural language phrases and 0ms localSchedulePreview cover all RFC 5545 patterns', () => {
  expect(localSchedulePreview('every 2 months on the 1st saturday', '2026-12-25')).toEqual({
    dueDate: '2027-01-02',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=+1SA',
    label: 'Every 2 months · 1st Sat · Starts Sat, Jan 2',
  });
  expect(localSchedulePreview('every 2 months 1st sat', '2026-12-25')).toEqual({
    dueDate: '2027-01-02',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=+1SA',
    label: 'Every 2 months · 1st Sat · Starts Sat, Jan 2',
  });
  expect(localSchedulePreview('every last friday', '2026-12-26')).toEqual({
    dueDate: '2027-01-29',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=-1FR',
    label: 'Monthly · Last Fri · Starts Fri, Jan 29',
  });
  expect(localSchedulePreview('every last weekday', '2026-02-01')).toEqual({
    dueDate: '2026-02-27',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
    label: 'Monthly · Last weekday · Starts Fri, Feb 27',
  });
  expect(localSchedulePreview('every 1st and 15th', '2026-12-10')).toEqual({
    dueDate: '2026-12-15',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15',
    label: 'Monthly · 1st, 15th · Starts Tue, Dec 15',
  });
  expect(localSchedulePreview('every 1st and 15th until 2027-12-31', '2026-12-10')).toEqual({
    dueDate: '2026-12-15',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15;UNTIL=20271231',
    label: 'Monthly · 1st, 15th · until 2027-12-31 · Starts Tue, Dec 15',
  });
  expect(localSchedulePreview('every saturday for 6 times', '2026-12-25')).toEqual({
    dueDate: '2026-12-26',
    recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=6',
    label: 'Weekly · 6 times · Starts Sat, Dec 26',
  });
  expect(previewDate('every 4th thursday of november', '2026-01-01', 'UTC').dueDate).toBe('2026-11-26');
  expect(writeRepeat(readRepeat('RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1', '2026-10-18'))).toBe(
    'RRULE:FREQ=MONTHLY;INTERVAL=1;BYDAY=+1MO',
  );
  expect(repeatLabel('RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1')).toBe('Monthly · 1st Mon');
  expect(nextOccurrencePreview('RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=+1SA', '2027-01-02', '2026-12-25')).toBe(
    'Next: Sat, Mar 6',
  );
  expect(localSchedulePreview('tomorrow at 9am', '2026-12-25')).toBeUndefined();
});

test('a future completion-based repeat previews the same next day as completing it today', () => {
  const today = '2027-01-01';
  const dueDate = '2027-01-12';
  const recurrence = 'every! 1 week until 2027-01-15';
  const next = advanceOccurrence(
    { dueDate, dueDatetime: '', dueTimezone: '', recurrence },
    Date.parse(today + 'T12:00:00Z'),
    'UTC',
  );
  expect(next?.dueDate).toBe('2027-01-08');
  expect(nextOccurrencePreview(recurrence, dueDate, today)).toBe('Next (if done today): Fri, Jan 8');
});

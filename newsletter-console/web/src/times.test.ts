import { describe, expect, it } from 'vitest';
import { dateOf, datesBetween, datesOf, dayStart, inSpan, legendIn } from './times.ts';

const NOON = new Date(2026, 9, 29, 12).getTime();

describe('issue dates on the time axis', () => {
  it('takes a date as its whole day, also over the end of a month and a change of the clocks', () => {
    expect(dateOf(dayStart('2026-10-29'))).toBe('2026-10-29');
    expect(dayStart(undefined)).toBeNaN();
    expect(datesBetween('2026-10-30', '2026-11-02')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']);
    expect(datesBetween('2026-10-30', '2026-10-29')).toEqual([]);
  });

  it('gives the dates of the time that is read, today among them; no ends for all of it', () => {
    expect(datesOf('7d', NOON)).toEqual({ first: '2026-10-23', last: '2026-10-29' });
    expect(datesOf('2026-10-02_2026-10-04', NOON)).toEqual({ first: '2026-10-02', last: '2026-10-04' });
    expect(datesOf('all', NOON)).toEqual({ first: '', last: '' });
  });

  it('keeps a date with no time to read in everything, and no missing date in a stretch', () => {
    const span = [dayStart('2026-10-02'), dayStart('2026-10-05')] as const;
    expect(['2026-10-01', '2026-10-02', '2026-10-04', '2026-10-05', undefined].map((at) => inSpan(at, span))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    expect(inSpan('2020-01-01', null)).toBe(true);
  });

  it('names in the legend only what the stretch holds', () => {
    const options = {
      at: datesBetween('2026-10-01', '2026-10-03').map(dayStart),
      to: dayStart('2026-10-04'),
      series: [
        { name: 'old', values: [5, 0, 0] },
        { name: 'new', colour: 5 as const, values: [0, 0, 5] },
      ],
    };
    expect(legendIn(options, null).map(({ name }) => name)).toEqual(['old', 'new']);
    expect(legendIn(options, [dayStart('2026-10-02'), dayStart('2026-10-04')])).toEqual([{ name: 'new', colour: 5 }]);
  });
});

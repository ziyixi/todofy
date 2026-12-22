/** Calendar days and the ranges the ledger was given (src/days.ts). */
import { describe, expect, it } from 'vitest';
import { addDays, dayCount, gaps, isDay, withRange } from '../src/days.ts';

const range = (start: string, end: string) => ({ start, end });

describe('calendar days', () => {
  it('knows the days that exist', () => {
    for (const day of ['2026-01-31', '2028-02-29', '2026-12-31']) expect(isDay(day), day).toBe(true);
    for (const day of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-1-1', '1999-01-01', '', '2026-01-01T00'])
      expect(isDay(day), day).toBe(false);
  });

  it('counts across months, years and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(dayCount(range('2026-12-01', '2027-01-01'))).toBe(32);
    expect(dayCount(range('2026-12-01', '2026-12-01'))).toBe(1);
    expect(dayCount(range('2026-12-02', '2026-12-01'))).toBe(0);
  });
});

describe('the ranges the ledger was given', () => {
  it('joins ranges that touch or overlap, in any order, and keeps the others apart', () => {
    const january = range('2026-01-01', '2026-01-31');
    const march = range('2026-03-01', '2026-03-31');
    expect(withRange([], january)).toEqual([january]);
    expect(withRange([march], january)).toEqual([january, march]);
    expect(withRange([january, march], range('2026-02-01', '2026-02-27'))).toEqual([
      range('2026-01-01', '2026-02-27'),
      march,
    ]);
    expect(withRange([january, march], range('2026-01-20', '2026-03-05'))).toEqual([range('2026-01-01', '2026-03-31')]);
    expect(withRange([range('2026-01-01', '2026-03-31')], range('2026-02-01', '2026-02-02'))).toEqual([
      range('2026-01-01', '2026-03-31'),
    ]);
  });

  it('names the days between them', () => {
    expect(gaps([])).toEqual([]);
    expect(gaps([range('2026-01-01', '2026-01-31')])).toEqual([]);
    expect(
      gaps([range('2026-01-01', '2026-01-31'), range('2026-02-02', '2026-02-03'), range('2026-03-01', '2026-03-02')]),
    ).toEqual([range('2026-02-01', '2026-02-01'), range('2026-02-04', '2026-02-28')]);
  });
});

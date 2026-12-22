import { SAMPLE_BOOK as book, SAMPLE_WORTH } from '../test/sample.ts';
import { monthOf } from './months.ts';
import { worthDays, worthMonths, worthSum } from './worth.ts';

const year = { from: monthOf('2026-01-01'), to: monthOf('2026-12-01') };

describe('worthMonths', () => {
  it('splits each change into what was saved and the rest', () => {
    const months = worthMonths(book, SAMPLE_WORTH, year);
    expect(months).toHaveLength(12);
    for (const { change, saved, rest } of months) expect((rest ?? NaN) + saved).toBe(change);
  });

  it('asks for the month before the range, where the first change starts', () => {
    expect(worthDays(year)).toEqual({ start: '2025-12-01', end: '2026-12-31' });
  });

  it('does not take a value from the middle of a month for its end', () => {
    const days = [
      { day: '2026-02-28', assetsCents: 1_000, debtsCents: 0 },
      { day: '2026-03-12', assetsCents: 2_000, debtsCents: 0 },
      { day: '2026-04-30', assetsCents: 3_000, debtsCents: 500 },
      { day: '2026-05-30', assetsCents: 4_000, debtsCents: 500 },
    ];
    const months = worthMonths(book, days, { from: monthOf('2026-03-01'), to: monthOf('2026-05-01') });
    expect(months.map((each) => each.change)).toEqual([null, null, 1_000]);
    expect(worthSum(months)?.change).toBe(1_000);
  });

  it('knows no savings, so no split, for a month the ledger does not have from its first day', () => {
    const months = worthMonths({ ...book, start: '2026-05-02' }, SAMPLE_WORTH, year);
    expect(months.map((each) => each.change !== null)).toEqual(Array.from({ length: 12 }, (_, at) => at >= 5));
  });

  it('takes the running month as far as it goes, and says nothing when nothing is known', () => {
    const [last] = worthMonths(book, SAMPLE_WORTH, { from: year.to, to: year.to });
    expect(last?.change).not.toBeNull();
    expect(worthSum(worthMonths(book, [], year))).toBeNull();
  });
});

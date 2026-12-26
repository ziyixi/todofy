import { SAMPLE_BOOK as book, SAMPLE_WORTH } from '../test/sample.ts';
import { lastDay, monthNumber, monthOf } from './months.ts';
import { worthDays, worthMonths, worthSum } from './worth.ts';

const year = { from: monthOf('2026-01-01'), to: monthOf('2026-12-01') };
/** Without any transaction, so that nothing is saved. */
const quiet = { ...book, rows: [] };

describe('worthMonths', () => {
  it('subtracts changing debts and sums only months with a measured change', () => {
    const days = [
      { day: '2025-12-31', assetsCents: 9000, debtsCents: 1500 },
      { day: '2026-01-31', assetsCents: 9000, debtsCents: 1000 },
    ];
    const months = worthMonths(quiet, days, { from: year.from, to: year.from });
    expect(months[0]?.change).toBe(500);
    expect(worthSum([...months, { month: year.from + 1, change: null, saved: 720, rest: null }])).toMatchObject({
      change: 500,
      saved: 0,
      rest: 500,
    });
  });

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
    const months = worthMonths(quiet, days, { from: monthOf('2026-03-01'), to: monthOf('2026-05-01') });
    expect(months.map((each) => each.change)).toEqual([null, null, 1_000]);
    expect(worthSum(months)?.change).toBe(1_000);
  });

  it('knows no savings, so no split, for a month the ledger does not have from its first day', () => {
    const months = worthMonths({ ...book, start: '2026-05-02' }, SAMPLE_WORTH, year);
    expect(months.map((each) => each.change !== null)).toEqual(Array.from({ length: 12 }, (_, at) => at >= 5));
  });

  it('knows no savings either for a month with days the ledger was never given', () => {
    const missing = [
      { start: '2026-04-29', end: '2026-05-01' },
      { start: '2026-08-10', end: '2026-08-16' },
    ];
    const months = worthMonths({ ...book, missing }, SAMPLE_WORTH, year);
    expect(months.filter((each) => each.change === null).map(({ month }) => monthNumber(month))).toEqual([4, 5, 8]);
  });

  /** One day a month's length: 100,000 dollars all through, and `more` on some days. */
  const flat = (more: Readonly<Record<string, number>>) =>
    ['2026-03', '2026-04', '2026-05'].flatMap((month) =>
      Array.from({ length: Number(lastDay(monthOf(`${month}-01`)).slice(8)) }, (_, index) => {
        const day = `${month}-${String(index + 1).padStart(2, '0')}`;
        return { day, assetsCents: 10_000_000 + (more[day] ?? 0), debtsCents: 0 };
      }),
    );
  const spring = { from: monthOf('2026-04-01'), to: monthOf('2026-05-01') };

  it('does not end a month on a day on which a bank did not answer', () => {
    const lost = { '2026-04-29': -900_000, '2026-04-30': -900_000 };
    expect(worthMonths(quiet, flat(lost), spring).map((each) => each.change)).toEqual([0, 0]);
    // The newest day may be one too, but nothing says so yet.
    expect(worthMonths(quiet, flat({ '2026-05-31': -900_000 }), spring)[1]?.change).toBe(-900_000);
  });

  it('keeps a move that stays, a small one, and money that came in and went out again', () => {
    const stays = Object.fromEntries(flat({}).flatMap(({ day }) => (day >= '2026-04-30' ? [[day, 500_000]] : [])));
    expect(worthMonths(quiet, flat(stays), spring).map((each) => each.change)).toEqual([500_000, 0]);
    expect(worthMonths(quiet, flat({ '2026-04-30': 200_000 }), spring).map((each) => each.change)).toEqual([
      200_000, -200_000,
    ]);
    const entry = { month: spring.from, merchant: '公司', group: '工资', category: '工资', account: '一' };
    const bank = { name: '一', ending: '' };
    const paid = [
      { ...entry, bank, day: '2026-04-30', cents: -600_000, kind: 'income' as const },
      { ...entry, bank, day: '2026-05-01', month: spring.to, cents: 600_000, kind: 'spending' as const },
    ];
    const months = worthMonths({ ...quiet, rows: paid }, flat({ '2026-04-30': 600_000 }), spring);
    expect(months.map(({ saved, rest }) => [saved, rest])).toEqual([
      [600_000, 0],
      [-600_000, 0],
    ]);
  });

  it('takes the running month as far as it goes, and says nothing when nothing is known', () => {
    const [last] = worthMonths(book, SAMPLE_WORTH, { from: year.to, to: year.to });
    expect(last?.change).not.toBeNull();
    expect(worthSum(worthMonths(book, [], year))).toBeNull();
  });
});

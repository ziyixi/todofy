import { SAMPLE_BOOK as book } from '../test/sample.ts';
import { total, type Row } from './book.ts';
import { halve, halvesOf, halfWords, pairOf, reasonsOf, regulars } from './compare.ts';
import { monthOf } from './months.ts';

const year = { from: monthOf('2026-01-01'), to: monthOf('2026-12-01') };
const month = (day: string) => ({ from: monthOf(day), to: monthOf(day) });

function payments(count: number, cents: number): Row[] {
  const day = '2026-01-02';
  const row = {
    day,
    month: monthOf(day),
    merchant: '拉面馆',
    kind: 'spending',
    account: '卡',
    bank: { name: '卡', ending: '' },
  } as const;
  return Array.from({ length: count }, () => ({ ...row, cents, group: '吃', category: '外食' }));
}

describe('pairOf', () => {
  it('stops last year at the same day while the last month is not over', () => {
    const pair = pairOf(book, year, 'year');
    expect(pair.name).toBe('去年同期');
    expect(pair.known).toBe(true);
    expect(pair.then.at(-1)?.day.slice(0, 4)).toBe('2025');
    expect(pair.then.every((row) => row.day <= '2025-12-21')).toBe(true);
  });

  it('steps back the full length of a multi-month comparison', () => {
    const pair = pairOf(book, { from: monthOf('2026-07-01'), to: monthOf('2026-09-01') }, 'before');
    expect(pair.thenRange).toEqual({ from: monthOf('2026-04-01'), to: monthOf('2026-06-01') });
  });

  it('compares a month with the whole month before it', () => {
    const pair = pairOf(book, month('2026-11-01'), 'before');
    expect(pair.name).toBe('上个月');
    expect(new Set(pair.then.map((row) => row.day.slice(0, 7)))).toEqual(new Set(['2026-10']));
  });

  it('says so when the ledger does not reach back far enough', () => {
    expect(pairOf(book, month('2025-03-01'), 'year').known).toBe(false);
  });
});

describe('reasonsOf', () => {
  const pair = pairOf(book, year, 'year');
  const reasons = reasonsOf(book, pair);

  it('adds up to the whole change, to a dollar a line', () => {
    const sum = reasons.changes.reduce((cents, change) => cents + change.cents, 0);
    expect(Math.abs(reasons.after - reasons.before - sum)).toBeLessThan(100 * 8);
    expect(reasons.after).toBe(total(pair.now));
  });

  it('keeps the rent with the everyday spending and sets a large one-off apart', () => {
    expect(regulars(book.rows)).toEqual(new Set(['公寓房租']));
    const oneOff = pair.now.filter(reasons.isOneOff).map((row) => row.merchant);
    expect(oneOff).toContain('电脑店');
    expect(oneOff).not.toContain('公寓房租');
  });

  it('sets the refund of a large one-off apart too, but not one of a regular payment', () => {
    const on = (day: string, merchant: string, cents: number): Row => ({
      ...(payments(1, cents)[0] as Row),
      day,
      month: monthOf(day),
      merchant,
    });
    const rent = ['01', '02', '03'].map((at) => on(`2026-${at}-01`, '房东', 90_000));
    const rows = [
      ...rent,
      on('2026-02-10', '航空公司', 126_000),
      on('2026-03-10', '航空公司', -126_000),
      on('2026-03-11', '房东', -50_000),
    ];
    const refunded = { ...book, rows, groups: [{ name: '吃', colour: 1 as const }] };
    const march = reasonsOf(refunded, pairOf(refunded, month('2026-03-01'), 'before'));
    expect(march.changes).toEqual([
      { group: '吃', cents: -50_000 },
      { group: null, cents: -252_000 },
    ]);
  });

  it('splits a category so that both halves are its whole change', () => {
    for (const { then, now, byCount, byPrice } of halvesOf(book, pair, reasons, '吃'))
      expect(byCount + byPrice).toBe(now.cents - then.cents);
  });
});

describe('halve', () => {
  it('blames the number of payments when the price stayed', () => {
    const halves = halve('外食', payments(4, 2_000), payments(7, 2_000));
    expect(halves).toMatchObject({ byCount: 6_000, byPrice: 0 });
    expect(halfWords(halves)).toBe('次数多了');
  });

  it('blames the price when the number of payments stayed', () => {
    const halves = halve('外食', payments(5, 2_000), payments(5, 1_500));
    expect(halves).toMatchObject({ byCount: 0, byPrice: -2_500 });
    expect(halfWords(halves)).toBe('每次便宜了');
  });

  it('has no price to compare when one side paid nothing', () => {
    expect(halve('外食', [], payments(2, 2_000))).toMatchObject({ byCount: 4_000, byPrice: 0 });
    expect(halfWords(halve('外食', payments(2, 2_000), []))).toBe('这次没有');
  });
});

it('counts purchases only, includes refunds in the net and averages both unit prices', () => {
  const split = halve('吃', payments(2, 1000), [...payments(3, 2100), ...payments(1, -300)]);
  expect(split).toMatchObject({
    then: { count: 2, each: 1000 },
    now: { count: 3, cents: 6000, each: 2000 },
    byCount: 1500,
    byPrice: 2500,
  });
});

import { balancesOf, daysFrom, eachDay, holding } from '../../test/ledger.ts';
import { lastingStep, PriceLookup, securityPrices, yardsticksFor } from './market.ts';

const DAYS = daysFrom('2026-01-01', 60);
const price = (index: number) => 100 + index / 10 + (index % 5) * 1.2;
const level = (of: (index: number) => number) =>
  balancesOf(
    'Example 401k',
    'retirement_401k',
    eachDay(DAYS, (_, index) => Math.round(of(index) * 100)),
  );
const prices = securityPrices([
  ...DAYS.map((day, index) => holding(day, 'Elsewhere', 'Exidx', 0, price(index))),
  ...DAYS.map((day, index) => holding(day, 'Elsewhere', 'OTHER', 10, 50 + ((index * 7) % 11))),
]);

describe('the yardstick of an account', () => {
  it('is the security whose price moves with it, also when the balance is a day behind', () => {
    for (const lag of [0, 1]) {
      const [found] = yardsticksFor(
        level((index) => 500 * price(Math.max(0, index - lag))),
        prices,
      );
      expect(found?.follows).toBe(true);
      expect(found?.prices).toBe(prices.get('EXIDX'));
      expect(found?.miss).toBeLessThan(0.001);
    }
  });

  it('is none when no price moves with it: then its own daily move is the doubt', () => {
    const found = yardsticksFor(
      level((index) => 50_000 + (index % 2) * 500),
      prices,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.follows).toBe(false);
    expect(found[0]?.miss).toBeCloseTo(0.01, 3);
  });

  it('has no doubt about an account that stands still between deposits', () => {
    const [found] = yardsticksFor(
      level((index) => 50_000 + Math.floor(index / 14) * 1_000),
      new Map(),
    );
    expect(found?.miss).toBe(0);
  });

  it('shows what was added between two windows, not what the price did', () => {
    const points = level((index) => (500 + (index >= 30 ? 10 : 0)) * price(index));
    const [before, after] = [
      { from: DAYS[22]!, to: DAYS[28]! },
      { from: DAYS[33]!, to: DAYS[38]! },
    ];
    const step = lastingStep(points, prices.get('EXIDX')!, before, after);
    expect(Math.abs((step ?? 0) - 10 * price(33) * 100)).toBeLessThan(100);
    expect(lastingStep(points, prices.get('EXIDX')!, before, { from: '2027-01-01', to: '2027-01-05' })).toBeNull();
  });

  it('lets a price stand for a long weekend, not for longer', () => {
    const lookup = new PriceLookup(new Map([['2026-01-02', 7]]));
    expect([lookup.at('2026-01-01', 0), lookup.at('2026-01-06', 0), lookup.at('2026-01-20', 0)]).toEqual([
      null,
      7,
      null,
    ]);
  });
});

import { change, exact, moreOrLess, percent, usd, when } from './format.ts';

describe('money', () => {
  it('rounds to dollars with a real minus sign, and never writes −$0', () => {
    expect([123_456, -123_456, -40].map(usd)).toEqual(['$1,235', '−$1,235', '$0']);
    expect([5_000, -5_000, 10].map(change)).toEqual(['+$50', '−$50', '$0']);
    expect(exact(-1_205)).toBe('−$12.05');
    expect(moreOrLess(-4_500)).toBe('少 $45');
    expect(percent(1, 0)).toBe('0%');
  });
});

describe('when', () => {
  it('names today and yesterday by the clock on the wall', () => {
    const now = new Date(2026, 11, 21, 9, 5);
    expect(when(new Date(2026, 11, 21, 8, 21), now)).toBe('今天 08:21');
    expect(when(new Date(2026, 11, 20, 23, 59), now)).toBe('昨天 23:59');
    expect(when(new Date(2026, 11, 3, 8, 0), now)).toBe('12/3 08:00');
  });
});

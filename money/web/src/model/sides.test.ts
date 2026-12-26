import { pairSides, transferName, type Side } from './sides.ts';

const side = (day: string, cents: number, merchant: string, account: string, place?: string): Side => ({
  day,
  cents,
  merchant,
  account,
  ...(place === undefined ? {} : { place }),
});
const pairs = (...sides: Side[]) => pairSides(sides, (each) => each).map(([out, into]) => [out.account, into.account]);

describe('pairSides', () => {
  it('pairs one amount that leaves an account and arrives in another within days', () => {
    const out = side('2026-03-02', 50_000, 'Bank Transfer', 'Checking');
    expect(pairs(out, side('2026-03-04', -50_000, 'Deposit', 'Savings'))).toEqual([['Checking', 'Savings']]);
    expect(pairs(out, side('2026-03-14', -50_000, 'Deposit', 'Savings'))).toEqual([]);
    expect(pairs(out, side('2026-03-02', -50_000, 'Deposit', 'Checking'))).toEqual([]);
    expect(pairs(out, side('2026-03-02', -50_000, 'Deposit', 'Savings', 'Elsewhere'))).toEqual([]);
  });

  it('prefers the names that go together, not the nearest day', () => {
    const usual = ['2026-01-05', '2026-02-05', '2026-03-05'].flatMap((day) => [
      side(day, 200_000, 'Birch Bank Transfer', 'Checking'),
      side(day, -200_000, 'From Example Bank', 'Savings'),
    ]);
    const paired = pairs(
      ...usual,
      side('2026-04-06', 100_000, 'Birch Bank Transfer', 'Checking'),
      side('2026-04-06', -100_000, 'Broker Moneyline', 'Second Checking'),
      side('2026-04-08', -100_000, 'From Example Bank', 'Savings'),
    );
    expect(paired).toEqual(Array(4).fill(['Checking', 'Savings']));
  });

  it('takes two names that never went together before for a coincidence when one of them is an old friend', () => {
    const old = ['2026-01-05', '2026-02-05', '2026-03-05', '2026-04-05'].map((day, index) =>
      side(day, 10_000 * (index + 1), 'Broker Moneyline', 'Checking'),
    );
    const strangers = [
      side('2026-05-05', 100_000, 'Broker Moneyline', 'Checking'),
      side('2026-05-06', -100_000, 'From Example Bank', 'Savings'),
    ];
    expect(pairs(...old, ...strangers)).toEqual([]);
    // Without the history nothing speaks against them.
    expect(pairs(...strangers)).toEqual([['Checking', 'Savings']]);
  });

  it('names whoever is behind a transfer without its references', () => {
    expect(transferName('Broker Moneyline 000123 Web ID: 99')).toBe(transferName('Broker Moneyline 555 Web ID: 42'));
  });
});

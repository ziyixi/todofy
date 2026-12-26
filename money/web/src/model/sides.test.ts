import { namesSomeone, pairSides, transferName, type Side } from './sides.ts';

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

  it('takes a round amount between two names that never went together for a coincidence', () => {
    const old = ['2026-01-05', '2026-02-05', '2026-03-05', '2026-04-05'].map((day) =>
      side(day, 100_000, 'Broker Moneyline', 'Checking'),
    );
    const strangers = [
      side('2026-05-05', 100_000, 'Broker Moneyline', 'Checking'),
      side('2026-05-06', -100_000, 'From Example Bank', 'Savings'),
    ];
    expect(pairs(...old, ...strangers)).toEqual([]);
    // Without the history nothing speaks against them.
    expect(pairs(...strangers)).toEqual([['Checking', 'Savings']]);
  });

  it('pairs two names that meet once over an amount that nothing else has', () => {
    const usual = ['2026-01-05', '2026-02-05', '2026-03-05', '2026-04-05', '2026-05-05'].flatMap((day, index) => [
      side(day, 100_000 * (index + 1), 'Birch Moneyline', 'Checking'),
      side(day, -100_000 * (index + 1), 'Electronic Funds Received', 'Brokerage'),
    ]);
    const wire = [
      side('2026-06-05', 4_000_000, 'Outgoing Wire Birch', 'Checking'),
      side('2026-06-05', -4_000_000, 'Electronic Funds Received', 'Brokerage'),
    ];
    expect(pairs(...usual, ...wire)).toHaveLength(6);
  });

  it('names whoever is behind a transfer without its references', () => {
    expect(transferName('Broker Moneyline 000123 Web ID: 99')).toBe(transferName('Broker Moneyline 555 Web ID: 42'));
  });

  it('tells two accounts apart that one kind of transfer goes to', () => {
    expect(transferName('Online Transfer to Alpha Roth')).not.toBe(transferName('Online Transfer to Birch Savings'));
    expect(transferName('Online Transfer 123')).toBe('online transfer');
    expect([namesSomeone('Online Transfer 123'), namesSomeone('Online Transfer to Alpha')]).toEqual([false, true]);
  });
});

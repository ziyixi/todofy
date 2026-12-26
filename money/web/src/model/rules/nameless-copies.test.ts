import { balancesOf, daysFrom, eachDay, entry } from '../../test/ledger.ts';
import { dropCopiedBalances, dropNamelessCopies } from './nameless-copies.ts';
import { INCOME, SPENDING } from './types.ts';

const paid = (account: string, more = {}) =>
  entry({ day: '2026-03-31', merchant: 'Interest', amountCents: -1_000, kind: INCOME, account, ...more });

describe('rows of an account without a name', () => {
  it('are dropped when a named account has the same ones, one for one', () => {
    const named = [paid('Example Checking'), paid('Example Checking')];
    for (const nameless of ['', '（无名称）'])
      expect(dropNamelessCopies([...named, paid(nameless), paid(nameless), paid(nameless)])).toEqual([
        ...named,
        paid(nameless),
      ]);
  });

  it('stay when they are not the same, or when the account has digits', () => {
    const rows = [
      paid('Example Checking'),
      paid('', { amountCents: -2_000 }),
      paid('', { kind: SPENDING }),
      paid('', { accountEnding: '0001' }),
      paid('Example Savings'),
    ];
    expect(dropNamelessCopies(rows)).toEqual(rows);
  });

  it('stay when only a few of them are elsewhere: a second account that is paid the same', () => {
    const own = ['2026-03-02', '2026-03-05', '2026-03-09'].map((day) =>
      entry({ day, merchant: 'Example Grocer', amountCents: 5_000, kind: SPENDING, account: '' }),
    );
    const rows = [paid('Example Checking'), paid(''), ...own];
    expect(dropNamelessCopies(rows)).toEqual(rows);
  });

  it('do not lean on a row that the owner excluded', () => {
    const rows = [paid('Example Checking', { excluded: true }), paid('')];
    expect(dropNamelessCopies(rows)).toEqual(rows);
  });

  it('take their balances along when those are the named account’s', () => {
    const days = daysFrom('2026-03-01', 10);
    const level = eachDay(days, (_, index) => 100_000 + index * 1_000);
    const named = balancesOf('Example Savings', 'savings', level);
    expect(dropCopiedBalances([...named, ...balancesOf('（无名称）', 'savings', level)])).toEqual(named);
    const other = balancesOf('（无名称）', 'savings', { ...level, '2026-03-04': 1 });
    expect(dropCopiedBalances([...named, ...other])).toEqual([...named, ...other]);
  });
});

import { entry } from '../../test/ledger.ts';
import { dropNamelessCopies } from './nameless-copies.ts';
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
});

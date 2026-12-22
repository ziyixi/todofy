import type { Row } from './book.ts';
import { monthOf } from './months.ts';
import { accountUses, moves, placed, placeName, UNNAMED } from './savings.ts';

function row(day: string, cents: number, kind: Row['kind'], merchant: string, account: string): Row {
  const bank = { name: account, ending: '' };
  return { day, month: monthOf(day), merchant, cents, kind, group: '吃', category: '买菜', account, bank };
}

/** An everyday account that is paid into and spent from, and a card that only pays. */
const EVERYDAY = [
  row('2026-01-01', -300_000, 'income', '公司工资', 'Checking'),
  ...[2, 3, 4].flatMap((day) => [
    row(`2026-01-0${day}`, 1_000, 'spending', '超市', 'Checking'),
    row(`2026-01-0${day}`, 1_000, 'spending', '超市', 'Card'),
  ]),
];
const of = (...transfers: Row[]) => moves([...EVERYDAY, ...transfers]).map(({ place, cents }) => [place, cents]);

describe('accountUses', () => {
  it('tells an everyday account, a card and a savings account apart by what they do', () => {
    const uses = accountUses([...EVERYDAY, row('2026-01-09', -5_000, 'transfer', 'Transfer', 'Reserve')]);
    expect(Object.fromEntries(uses)).toEqual({ Checking: 'daily', Card: 'card', Reserve: 'savings' });
  });
});

describe('moves', () => {
  it('names the destination by its name when only one side is known', () => {
    expect(of(row('2026-01-10', 60_000, 'transfer', 'ACH Transfer to Example Brokerage #1234', 'Checking'))).toEqual([
      ['Example Brokerage', 60_000],
    ]);
    expect(of(row('2026-01-10', 60_000, 'transfer', '转到券商账户', 'Checking'))).toEqual([['券商账户', 60_000]]);
  });

  it('counts a transfer with both sides once, under the account it arrived in', () => {
    const both = [
      row('2026-01-10', 60_000, 'transfer', 'Online transfer', 'Checking'),
      row('2026-01-12', -60_000, 'transfer', 'Deposit', 'Reserve'),
    ];
    expect(of(...both)).toEqual([['Reserve', 60_000]]);
  });

  it('takes money back out of its place', () => {
    expect(of(row('2026-01-10', -20_000, 'transfer', '从券商账户转回', 'Checking'))).toEqual([['券商账户', -20_000]]);
  });

  it('is not fooled by a card payment, from either side', () => {
    expect(
      of(
        row('2026-01-10', 90_000, 'transfer', 'Example Card Autopay', 'Checking'),
        row('2026-01-20', -70_000, 'transfer', 'Payment Thank You', 'Card'),
        row('2026-01-21', 70_000, 'transfer', '信用卡还款', 'Checking'),
      ),
    ).toEqual([]);
  });

  it('sums the places, the largest first', () => {
    const all = moves([
      ...EVERYDAY,
      row('2026-01-10', 10_000, 'transfer', '转到甲', 'Checking'),
      row('2026-01-11', 40_000, 'transfer', '转到乙', 'Checking'),
      row('2026-01-12', 5_000, 'transfer', '转到甲', 'Checking'),
    ]);
    expect(placed(all)).toEqual([
      ['乙', 40_000],
      ['甲', 15_000],
    ]);
  });
});

describe('placeName', () => {
  it('prefers an account the ledger knows, and never answers nothing', () => {
    const accounts = ['Reserve', 'Card'].map((account) => ({ account, bank: { name: account, ending: '' } }));
    expect(placeName('Transfer to reserve 9921', accounts)).toBe('Reserve');
    expect(placeName('ONLINE TRANSFER REF #IB0XYZ')).toBe(UNNAMED);
  });

  it('tells accounts of one name apart by the last digits, and says the name alone without them', () => {
    const accounts = ['0011', '0022'].map((ending) => ({
      account: `Reserve ··${ending}`,
      bank: { name: 'Reserve', ending },
    }));
    expect(placeName('Transfer to Reserve ...0022', accounts)).toBe('Reserve ··0022');
    expect(placeName('ONLINE TRANSFER TO XXXX0011 REF 7700110', accounts)).toBe('Reserve ··0011');
    expect(placeName('Transfer to Reserve', accounts)).toBe('Reserve');
  });
});

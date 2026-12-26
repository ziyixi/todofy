import type { Row } from './book.ts';
import { monthOf } from './months.ts';
import { accountUses, moves, otherSides, placed, placeName, UNNAMED } from './savings.ts';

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
  it('tells an everyday account, a card, a loan and a savings account apart', () => {
    const uses = accountUses(
      [
        ...EVERYDAY,
        row('2026-01-09', -5_000, 'transfer', 'Transfer', 'Reserve'),
        row('2026-01-10', -100_000, 'transfer', 'Loan Payment', 'Auto Loan'),
      ],
      undefined,
      new Map([
        ['Checking', 'checking'],
        ['Card', 'credit'],
        ['Reserve', 'savings'],
        ['Auto Loan', 'loan'],
      ]),
    );
    expect(Object.fromEntries(uses)).toEqual({
      Checking: 'daily',
      Card: 'card',
      Reserve: 'savings',
      'Auto Loan': 'loan',
    });
  });

  it('never counts loan payments or loan balances as savings moves, and ignores empty account names in place matching', () => {
    const loanPayment = [
      ...EVERYDAY,
      row('2026-01-10', 80_000, 'transfer', 'Monthly Payment', 'Checking'),
      row('2026-01-11', -80_000, 'transfer', 'Monthly Payment', 'Auto Loan'),
      row('2026-01-12', -50_000, 'transfer', 'Lonely Loan Credit', 'Auto Loan'),
    ];
    const kinds = new Map([
      ['Checking', 'checking' as const],
      ['Card', 'credit' as const],
      ['Auto Loan', 'loan' as const],
    ]);
    expect(moves(loanPayment, kinds)).toEqual([]);
    expect(placeName('Transfer to Broker', [{ account: '（无名称）', bank: { name: '', ending: '' } }])).toBe('Broker');
  });
});

describe('a ledger of two weeks', () => {
  /** An account that only gets the pay and passes it on, two cards hardly used, and savings with some interest. */
  const passing = [
    row('2026-01-02', -400_000, 'income', 'Example Payroll', 'Main'),
    row('2026-01-03', 60_000, 'transfer', 'Example Credit Crd Autopay', 'Main'),
    row('2026-01-02', -60_000, 'transfer', 'Automatic Payment - Thank', 'Blue'),
    row('2026-01-04', 30_000, 'transfer', 'Broker', 'Main'),
    row('2026-01-03', -30_000, 'transfer', 'Payment', 'Green'),
    row('2026-01-04', 2_000, 'spending', '超市', 'Green'),
    row('2026-01-05', 1_500, 'spending', '超市', 'Example Card'),
    row('2026-01-06', 100_000, 'transfer', 'Broker', 'Main'),
    row('2026-01-05', -100_000, 'transfer', 'From Example Bank', 'Reserve'),
    row('2026-01-07', -20, 'income', 'Interest Payment', 'Reserve'),
    row('2026-01-07', 5_000, 'transfer', 'Broker', 'Main'),
  ];

  it('knows the everyday account by the cards it pays, and a card by being paid', () => {
    expect(Object.fromEntries(accountUses(passing))).toEqual({
      Main: 'daily',
      Blue: 'card',
      Green: 'card',
      'Example Card': 'card',
      Reserve: 'savings',
    });
  });

  it('counts neither the pay passing through nor the cards as savings, but the interest', () => {
    expect(placed(moves(passing))).toEqual([
      ['Reserve', 100_020],
      ['Broker', 5_000],
    ]);
  });

  it('does not take the everyday account for a card when a payment comes in now and then', () => {
    const friend = row('2026-01-08', -4_000, 'transfer', 'Zelle payment from A Friend', 'Main');
    const shop = row('2026-01-08', 2_000, 'spending', '超市', 'Main');
    expect(accountUses([...passing, friend, shop]).get('Main')).toBe('daily');
    expect(placed(moves([...passing, friend, shop]))).toEqual(placed(moves(passing)));
    // Nor when the ledger shows no card it pays: it is paid into more often than it is paid off.
    const pays = ['2026-01-16', '2026-01-30'].map((day) => row(day, -400_000, 'income', 'Payroll', 'Main'));
    const shops = ['02', '03', '04'].map((day) => row(`2026-01-${day}`, 2_000, 'spending', '超市', 'Main'));
    expect(accountUses([...pays, ...shops, friend]).get('Main')).toBe('daily');
  });

  it('knows a card that gives cash back', () => {
    const months = ['01', '02', '03'].flatMap((at) => [
      row(`2026-${at}-10`, 5_000, 'spending', '超市', 'Blue'),
      row(`2026-${at}-20`, -5_000, 'transfer', 'Payment Thank You', 'Blue'),
      row(`2026-${at}-28`, -50, 'income', 'Cash Back', 'Blue'),
    ]);
    expect(accountUses(months).get('Blue')).toBe('card');
  });

  it('keeps a savings account one that has a fee now and then', () => {
    const interest = Array.from({ length: 12 }, (_, month) =>
      row(`2026-${String(month + 1).padStart(2, '0')}-28`, -100, 'income', 'Interest', 'Reserve'),
    );
    const fees = ['04', '05', '06'].map((month) => row(`2026-${month}-01`, 300, 'spending', 'Fee', 'Reserve'));
    expect(accountUses([...interest, ...fees]).get('Reserve')).toBe('savings');
    expect(placed(moves([...interest, ...fees]))).toEqual([['Reserve', 300]]);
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

  it('never takes a row that moves nothing for the other side of a transfer', () => {
    const fund = { ...row('2026-01-12', 5_000, 'transfer', 'Example Fund', 'Health'), skipMove: true };
    const sent = row('2026-01-12', 5_000, 'transfer', 'Transfer to Reserve', 'Checking');
    const back = row('2026-01-12', -5_000, 'transfer', 'Example Fund', 'Reserve');
    expect([...otherSides([...EVERYDAY, fund, sent, back])]).toEqual([[sent, back]]);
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

  it('takes a transfer that a rule placed out of its savings account and into the other one', () => {
    const uses = new Map([['Reserve', 'savings'] as const, ['Broker', 'investment'] as const]);
    const cents = (from: number) =>
      moves([{ ...row('2026-01-10', from, 'transfer', 'Online Transfer', 'Reserve'), place: 'Broker' }], uses).map(
        (move) => [move.place, move.cents],
      );
    expect(cents(50_000)).toEqual([
      ['Reserve', -50_000],
      ['Broker', 50_000],
    ]);
    expect(cents(-50_000)).toEqual([
      ['Reserve', 50_000],
      ['Broker', -50_000],
    ]);
  });

  it('believes a rule that knows the account, also when the name sounds like a payment', () => {
    const autopay = row('2026-01-10', 50_000, 'transfer', 'Example Broker Autopay', 'Checking');
    expect(of(autopay)).toEqual([]);
    expect(of({ ...autopay, place: 'Example Broker' })).toEqual([['Example Broker', 50_000]]);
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
    expect(placeName('Example Funds Svc Llc Moneyline X1y2z')).toBe('Example Funds');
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

it('subtracts a paired withdrawal from the savings account', () => {
  const out = row('2026-01-12', 4000, 'transfer', 'Transfer', 'Reserve');
  const into = row('2026-01-12', -4000, 'transfer', 'Transfer', 'Checking');
  expect(
    placed(
      moves(
        [...EVERYDAY, out, into],
        new Map([
          ['Reserve', 'savings'],
          ['Checking', 'checking'],
        ]),
      ),
    ),
  ).toEqual([['Reserve', -4000]]);
});

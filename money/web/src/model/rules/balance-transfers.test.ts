/** Rule 5: where a transfer went when the ledger has one side of it, or none. Invented accounts and round numbers. */
import { balancesOf, daysFrom, eachDay, entry } from '../../test/ledger.ts';
import { inferBalanceTransfers } from './balance-transfers.ts';
import { INCOME, SPENDING, TRANSFER, type BalancePoint, type ClassifiedEntry } from './types.ts';

const displayName = (account: string) => account;
const infer = (entries: readonly ClassifiedEntry[], balances: readonly BalancePoint[]) =>
  inferBalanceTransfers(entries, balances, displayName);

const DAYS = daysFrom('2026-06-01', 40);
/** A brokerage account that moves by up to 1.5% a day, with what was put into it from a day on. */
function brokerage(account: string, put: Readonly<Record<string, number>>, opening = 10_000_000): BalancePoint[] {
  let level = opening;
  return balancesOf(
    account,
    'investment',
    eachDay(DAYS, (day, index) => {
      level += put[day] ?? 0;
      return Math.round(level * (1 + [0, 0.006, -0.004, 0.008, -0.006, 0.003, -0.002][index % 7]!));
    }),
  );
}
const flat = (account: string, kind: BalancePoint['kind'], put: Readonly<Record<string, number>>, opening: number) => {
  let level = opening;
  return balancesOf(
    account,
    kind,
    eachDay(DAYS, (day) => (level += put[day] ?? 0)),
  );
};
const sent = (day: string, amountCents: number, merchant: string, more: Partial<ClassifiedEntry> = {}) =>
  entry({ day, merchant, amountCents, kind: TRANSFER, ...more });

describe('Rule 5: a transfer with one row', () => {
  it('finds the account whose balance it changed, also when days are missing', () => {
    const balances = [
      ...balancesOf('Example Checking', 'checking', { '2026-04-01': 2_000_000, '2026-04-04': 1_500_000 }),
      ...balancesOf('Example Brokerage', 'investment', { '2026-04-02': 1_000_000, '2026-04-05': 1_502_000 }),
    ];
    const row = entry({ day: '2026-04-03', merchant: 'Online Debit 9981', amountCents: 500_000, kind: SPENDING });
    const { entries, explainedDeltas } = infer([row], balances);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: TRANSFER,
      place: 'Example Brokerage',
      savingsKind: 'investment',
      rule: 'balance-transfers',
    });
    // The brokerage's rise and the everyday account's own drop.
    expect(explainedDeltas.size).toBe(2);
  });

  it('finds it days after the bank dated the row, and two rows of one name in one change', () => {
    const balances = brokerage('Example Brokerage', { '2026-06-15': 1_000_000, '2026-06-28': 900_000 });
    const rows = [
      sent('2026-06-09', 1_000_000, 'Broker Moneyline'),
      sent('2026-06-24', 400_000, 'Broker Moneyline'),
      sent('2026-06-25', 500_000, 'Broker Moneyline'),
    ];
    expect(infer(rows, balances).entries.map(({ place }) => place)).toEqual(Array(3).fill('Example Brokerage'));
  });

  it('does not take the payment of a card, a loan or another bill for one', () => {
    const balances = brokerage('Example Brokerage', { '2026-06-15': 1_000_000 });
    for (const merchant of ['Example Card Autopay', 'Online Payment 12345', 'Mortgage 12', 'Bill Pay Rent'])
      expect(infer([sent('2026-06-14', 1_000_000, merchant)], balances).entries[0]?.place).toBeUndefined();
    const rent = entry({
      day: '2026-06-14',
      merchant: 'Rent',
      amountCents: 1_000_000,
      kind: SPENDING,
      category: '房租',
    });
    expect(infer([rent], balances).entries).toEqual([rent]);
  });

  it('does not take what was charged to a card for one', () => {
    const balances = [
      ...brokerage('Example Brokerage', { '2026-06-15': 350_000 }),
      ...balancesOf('Example Card', 'credit', { '2026-06-13': 0, '2026-06-14': 350_000 }),
    ];
    const charge = entry({
      day: '2026-06-14',
      merchant: 'Example Homes',
      amountCents: 350_000,
      kind: SPENDING,
      account: 'Example Card',
    });
    expect(infer([charge], balances).entries[0]).toEqual(charge);
  });

  it('leaves a small transfer alone where every day moves as much', () => {
    const balances = brokerage('Example Brokerage', { '2026-06-15': 20_000 });
    expect(infer([sent('2026-06-14', 20_000, 'Weekly Invest')], balances).entries[0]?.place).toBeUndefined();
  });

  it('sends a name that nearly always goes to one account there too when the balance does not show it', () => {
    const put = { '2026-06-05': 900_000, '2026-06-15': 1_000_000, '2026-06-25': 1_100_000 };
    const rows = [
      sent('2026-06-04', 900_000, 'Broker Moneyline'),
      sent('2026-06-14', 1_000_000, 'Broker Moneyline'),
      sent('2026-06-24', 1_100_000, 'Broker Moneyline'),
      sent('2026-07-01', 20_000, 'Broker Moneyline'),
    ];
    const { entries } = infer(rows, brokerage('Example Brokerage', put));
    expect(entries.map(({ place }) => place)).toEqual(Array(4).fill('Example Brokerage'));
  });

  it('prefers the account of the institution that the transfer names', () => {
    const put = { '2026-06-15': 700_000 };
    const balances = [...brokerage('Alpha Individual', put), ...brokerage('Birchwood Individual', put)];
    const { entries } = infer([sent('2026-06-14', 700_000, 'Birchwood Funds')], balances);
    expect(entries[0]?.place).toBe('Birchwood Individual');
  });

  it('never sends the owner’s money to a 401(k) or into a stock plan', () => {
    const balances = [
      ...flat('Example 401k', 'retirement_401k', { '2026-06-15': 700_000 }, 5_000_000),
      ...flat('Example Stock Plan', 'stock_plan', { '2026-06-15': 700_000 }, 5_000_000),
    ];
    expect(infer([sent('2026-06-14', 700_000, 'Transfer')], balances).entries[0]?.place).toBeUndefined();
  });

  it('takes no pay for one because a brokerage account fell on the same day', () => {
    const fell = brokerage('Example Brokerage', { '2026-06-15': -240_000 });
    const pay = (day: string) => entry({ day, merchant: 'Example Studios LLC', amountCents: -250_000, kind: INCOME });
    const once = pay('2026-06-15');
    expect(infer([once], fell).entries).toEqual([once]);
    // The exact amount, but it comes every month.
    const often = ['2026-04-15', '2026-05-15', '2026-06-15'].map(pay);
    expect(infer(often, brokerage('Example Brokerage', { '2026-06-15': -250_000 })).entries).toEqual(often);
    const bill = entry({ day: '2026-06-14', merchant: 'Example Contractor', amountCents: 250_000, kind: SPENDING });
    expect(infer([bill], brokerage('Example Brokerage', { '2026-06-15': 240_000 })).entries).toEqual([bill]);
  });

  it('calls both sides one when the source calls a side income or spending without a category', () => {
    const out = (kind: typeof SPENDING | typeof TRANSFER) =>
      entry({ day: '2026-06-10', merchant: 'Transfer to Savings', amountCents: 200_000, kind });
    const into = entry({
      ...{ day: '2026-06-10', merchant: 'Deposit from Checking', amountCents: -200_000, kind: INCOME },
      account: 'Example Savings',
    });
    for (const kind of [SPENDING, TRANSFER] as const)
      expect(infer([out(kind), into], []).entries.map((row) => row.kind)).toEqual([TRANSFER, TRANSFER]);
    const bought = { ...into, category: '工资' };
    expect(infer([out(TRANSFER), bought], []).entries.map((row) => row.kind)).toEqual([TRANSFER, INCOME]);
  });

  it('sends a transfer that names another account nowhere else, and an unnamed one to where the amount shows', () => {
    const roth = ['2026-06-03', '2026-06-08', '2026-06-13', '2026-06-18'];
    const put = Object.fromEntries(roth.map((day, index) => [day, 600_000 + index * 10_000]));
    const rows = roth.map((day, index) => sent(day, 600_000 + index * 10_000, 'Online Transfer to Alpha Roth'));
    const other = sent('2026-06-22', 500_000, 'Online Transfer to Birch Savings');
    const { entries } = infer([...rows, other], flat('Alpha Roth', 'roth_ira', put, 1_000_000));
    expect(entries.map(({ place }) => place)).toEqual([...Array<string>(4).fill('Alpha Roth'), undefined]);

    const usual = ['2026-06-01', '2026-06-05', '2026-06-09', '2026-06-13'].flatMap((day, index) => [
      sent(day, 50_000 + index * 1_000, 'Online Transfer'),
      sent(day, -50_000 - index * 1_000, 'Online Transfer', { account: 'Example Savings' }),
    ]);
    const large = sent('2026-06-20', 600_000, 'Online Transfer');
    const placed = infer(
      [...usual, large],
      flat('Example Brokerage', 'investment', { '2026-06-20': 600_000 }, 1_000_000),
    );
    expect(placed.entries.at(-1)?.place).toBe('Example Brokerage');
  });

  it('says that nothing was saved when it stays among everyday accounts', () => {
    const balances = [
      ...flat('Example Checking', 'checking', { '2026-06-02': -400_000 }, 1_500_000),
      ...flat('Second Checking', 'checking', { '2026-06-03': 400_000 }, 500_000),
    ];
    const { entries } = infer([sent('2026-06-02', 400_000, 'Online Transfer')], balances);
    expect(entries[0]).toMatchObject({ kind: TRANSFER, skipMove: true, rule: 'balance-transfers' });
    expect(entries[0]?.place).toBeUndefined();
  });

  it('leaves the salary an income although some balance rose as much', () => {
    const balances = brokerage('Example Brokerage', { '2026-06-15': 500_000 });
    const salary = entry({ day: '2026-06-15', merchant: 'Example Payroll', amountCents: -500_000, kind: INCOME });
    expect(infer([salary], balances).entries).toEqual([salary]);
  });
});

describe('Rule 5: a transfer without a row', () => {
  it('makes one transfer of a drop and a rise of one amount, as an estimate', () => {
    const balances = [
      ...flat('Example Checking', 'checking', { '2026-06-02': -300_000 }, 1_000_000),
      ...flat('Example Roth', 'roth_ira', { '2026-06-04': 300_000 }, 2_000_000),
    ];
    const { entries } = infer([], balances);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: TRANSFER,
      amountCents: 300_000,
      place: 'Example Roth',
      savingsKind: 'retirement',
      estimated: true,
      synthetic: true,
    });
  });

  it('takes no two ordinary days for one, but a move far beyond them', () => {
    // Two accounts that move about 1% a day, a drop of 12 and a rise of 12.1 on neighbouring days among them.
    const rows = [
      ['2026-06-01', 10_000_000, 10_000_000, 2_000_000],
      ['2026-06-02', 10_120_000, 9_890_000, 1_990_000],
      ['2026-06-03', 9_990_000, 10_010_000, 2_005_000],
      ['2026-06-04', 10_130_000, 9_870_000, 1_995_000],
      ['2026-06-05', 10_000_000, 10_020_000, 2_000_000],
      ['2026-06-08', 10_140_000, 9_880_000, 1_985_000],
      ['2026-06-09', 10_010_000, 10_000_000, 2_000_000],
      ['2026-06-10', 10_130_000, 9_880_000, 1_990_000],
      ['2026-06-11', 10_010_000, 9_890_000, 1_995_000],
      ['2026-06-12', 10_020_000, 10_011_000, 2_000_000],
      ['2026-06-15', 10_040_000, 10_000_000, 1_400_000],
      ['2026-06-16', 10_050_000, 10_600_000, 1_400_000],
    ] as const;
    const column = (at: 1 | 2 | 3) => Object.fromEntries(rows.map((row) => [row[0], row[at]]));
    const { entries } = infer(
      [],
      [
        ...balancesOf('Example Stock Plan', 'stock_plan', column(1)),
        ...balancesOf('Example Brokerage', 'investment', column(2)),
        ...balancesOf('Example Checking', 'checking', column(3)),
      ],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ day: '2026-06-15', amountCents: 600_000, place: 'Example Brokerage' });
  });

  it('takes no ordinary fall and rise of two market accounts for one, but a whole account that moved', () => {
    const days = { '2026-06-01': 10_000_000, '2026-06-02': 10_000_000, '2026-06-03': 10_000_000 };
    const pair = (left: number, arrives: number) =>
      infer(
        [],
        [
          ...balancesOf('Example Brokerage', 'investment', { ...days, '2026-06-04': left }),
          ...balancesOf('Example Fund', 'investment', { ...days, '2026-06-04': 10_000_000 + arrives }),
        ],
      ).entries.length;
    expect(pair(9_500_000, 505_000)).toBe(0);
    expect(pair(9_500_000, 500_000)).toBe(2);
    expect(pair(0, 9_900_000)).toBe(2);
  });
});

/** Synthetic unit tests for Rule 9: Treasury / bond account interest estimation (`balance_growth - net_transfers`). */
import { balancesOf, daysFrom, eachDay, entry, holding } from '../../test/ledger.ts';
import { classifyLedger } from './index.ts';
import { estimateTreasuryInterest } from './treasury-interest.ts';
import { INCOME, TRANSFER, type BalancePoint, type ClassifiedEntry, type HoldingPoint } from './types.ts';

const displayName = (account: string) => account;

describe('Rule 9: Treasury / bond account interest estimation', () => {
  it('computes monthly interest = balance_growth - net_transfers_in_out and tags rows estimated', () => {
    const balances: BalancePoint[] = [
      // Jan: $100,000 -> $100,420 (no transfers -> $420 interest)
      {
        day: '2026-01-01',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 10_000_000,
      },
      {
        day: '2026-01-31',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 10_042_000,
      },
      // Feb: $100,420 -> $110,850 with +$10,000 transfer in -> $430 interest
      {
        day: '2026-02-28',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 11_085_000,
      },
      // Mar: $110,850 -> $106,300 with -$5,000 withdrawal -> $450 interest
      {
        day: '2026-03-31',
        account: 'Example Treasury',
        accountEnding: '0077',
        kind: 'investment',
        balanceCents: 10_630_000,
      },
    ];
    const entries: ClassifiedEntry[] = [
      // Two-sided Feb deposit ($10,000) — must be counted ONCE, not twice!
      {
        day: '2026-02-10',
        merchant: 'Transfer to Example Treasury',
        amountCents: 1_000_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
        place: 'Example Treasury',
      },
      {
        day: '2026-02-11',
        merchant: 'ACH Deposit',
        amountCents: -1_000_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Treasury',
        accountEnding: '0077',
        excluded: false,
      },
      // One-sided Mar withdrawal (-$5,000 out of Treasury)
      {
        day: '2026-03-15',
        merchant: 'Transfer from Example Treasury',
        amountCents: -500_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
        place: 'Example Treasury',
      },
    ];
    const result = estimateTreasuryInterest(entries, balances, [], displayName);
    const interest = result.filter((row) => row.rule === 'treasury-interest');
    expect(interest.map((row) => [row.day, row.amountCents, row.estimated, row.sourceKind])).toEqual([
      ['2026-01-31', -42_000, true, 'interest'],
      ['2026-02-28', -43_000, true, 'interest'],
      ['2026-03-31', -45_000, true, 'interest'],
    ]);
  });

  it('skips months that already have raw interest income, ignores negative drops, and supports Treasury-holding accounts', () => {
    const balances: BalancePoint[] = [
      {
        day: '2026-04-01',
        account: 'Example Bond Sleeve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-04-30',
        account: 'Example Bond Sleeve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_020_000,
      },
      // Account named plainly, identified via SGOV Treasury-only holdings
      {
        day: '2026-04-01',
        account: 'Example Cash Reserve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-04-30',
        account: 'Example Cash Reserve',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_018_000,
      },
    ];
    const holdings: HoldingPoint[] = [
      {
        day: '2026-04-15',
        account: 'Example Cash Reserve',
        accountEnding: '',
        security: 'SGOV',
        unitsMicros: 500_000_000,
        priceMicros: 100_000_000,
      },
    ];
    const rawEntries: ClassifiedEntry[] = [
      {
        day: '2026-04-28',
        merchant: 'Treasury Interest Payment',
        amountCents: -20_000,
        kind: INCOME,
        category: '利息',
        parentCategory: '利息',
        account: 'Example Bond Sleeve',
        accountEnding: '',
        excluded: false,
      },
    ];
    const classified = classifyLedger(rawEntries, balances, holdings);
    const estimated = classified.entries.filter((row) => row.rule === 'treasury-interest');
    expect(estimated).toHaveLength(1);
    expect(estimated[0]).toMatchObject({
      account: 'Example Cash Reserve',
      amountCents: -18_000,
      estimated: true,
      sourceKind: 'interest',
    });
  });

  it('detects unnamed steady-yield Treasury brokerage accounts from low-volatility balance profile while rejecting equity ETF accounts', () => {
    const dayStr = (offset: number): string => {
      const date = new Date(Date.UTC(2026, 0, 1 + offset));
      return date.toISOString().slice(0, 10);
    };
    const balances: BalancePoint[] = [];
    // Account A: Plain brokerage name (no "treasury"/"bond"), zero holdings, zero raw interest tx.
    // 60 daily balance points (~4.2% APR = ~$11.50/day on $100k) plus one +$10,000 transfer on day 35.
    let tbillCents = 10_000_000;
    // Account B: Normal equity brokerage account with daily >0.5% ups and downs (~5% net over 60 days).
    let equityCents = 10_000_000;
    const equityMoves = [70_000, -85_000, 95_000, -60_000, 45_000, -75_000, 110_000, -80_000];
    for (let day = 0; day < 60; day++) {
      if (day > 0) {
        tbillCents += 1_150; // steady +0.0115%/day (~4.2% APR)
        if (day === 35) tbillCents += 1_000_000; // +$10,000 transfer in on 2026-02-05
        equityCents += equityMoves[day % equityMoves.length] ?? 0;
      }
      balances.push(
        {
          day: dayStr(day),
          account: 'Example Brokerage Alpha',
          accountEnding: '0088',
          kind: 'investment',
          balanceCents: tbillCents,
        },
        {
          day: dayStr(day),
          account: 'Example Brokerage Beta',
          accountEnding: '0089',
          kind: 'investment',
          balanceCents: equityCents,
        },
      );
    }
    // Also test plural/underscore account name matching (`treasury_direct` / `T-Bills`)
    balances.push(
      {
        day: '2026-01-01',
        account: 'treasury_direct T-Bills',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-01-31',
        account: 'treasury_direct T-Bills',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 5_017_500,
      },
    );
    const entries: ClassifiedEntry[] = [
      {
        day: dayStr(34),
        merchant: 'Transfer to Example Brokerage Alpha',
        amountCents: 1_000_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
        place: 'Example Brokerage Alpha',
      },
    ];
    const result = estimateTreasuryInterest(entries, balances, [], displayName);
    const estimated = result.filter((row) => row.rule === 'treasury-interest');
    // Account A (Jan 30 days * $11.50 = $345, Feb 28 days * $11.50 = $322) + treasury_direct ($175)
    expect(
      estimated.filter((row) => row.account === 'Example Brokerage Alpha').map((row) => [row.day, row.amountCents]),
    ).toEqual([
      ['2026-01-31', -34_500],
      ['2026-02-28', -32_200],
    ]);
    expect(estimated.filter((row) => row.account === 'treasury_direct T-Bills')).toHaveLength(1);
    // Equity account Beta must NEVER be falsely classified as Treasury!
    expect(estimated.filter((row) => row.account === 'Example Brokerage Beta')).toEqual([]);
  });

  describe('an account that only holds Treasury bills', () => {
    const NAME = 'Example Individual';
    const DAYS = daysFrom('2026-01-01', 90);
    const PER_DAY = 1_000;
    /** 100,000 that earns 10 a day, with what else happens to the balance on some days. */
    const bills = (extra: (day: string) => number = () => 0) =>
      balancesOf(
        NAME,
        'investment',
        eachDay(DAYS, (day, index) => 10_000_000 + index * PER_DAY + extra(day)),
      );
    const interest = (balances: readonly BalancePoint[], entries: ClassifiedEntry[] = [], held: HoldingPoint[] = []) =>
      estimateTreasuryInterest(entries, balances, held, displayName)
        .filter((row) => row.rule === 'treasury-interest')
        .map((row) => [row.day, -row.amountCents]);
    const MONTHS = [
      ['2026-01-31', 30 * PER_DAY],
      ['2026-02-28', 28 * PER_DAY],
      ['2026-03-31', 31 * PER_DAY],
    ];

    it('shows its interest month by month', () => {
      expect(interest(bills())).toEqual(MONTHS);
    });

    it('is not misled by a bill that shows twice, or not at all, while it settles', () => {
      const settling = (day: string) =>
        day >= '2026-01-30' && day <= '2026-02-02' ? 2_000_000 : day === '2026-03-10' ? -3_000_000 : 0;
      const sums = interest(bills(settling)).map(([, cents]) => Number(cents));
      expect(sums.reduce((sum, cents) => sum + cents, 0)).toBe(89 * PER_DAY);
      for (const cents of sums) expect(cents).toBeLessThanOrEqual(34 * PER_DAY);
    });

    it('takes no transfer for interest, whether the ledger has it, dates it otherwise or lacks it', () => {
      const put = (from: string, cents: number) => (day: string) => (day >= from ? cents : 0);
      const sent = entry({
        day: '2026-02-08',
        merchant: 'Broker Moneyline',
        amountCents: 1_000_000,
        kind: TRANSFER,
        place: NAME,
      });
      expect(interest(bills(put('2026-02-08', 1_000_000)), [sent])).toEqual(MONTHS);
      // The balance shows it three days later: the days between are off the line, and nothing is lost.
      expect(interest(bills(put('2026-02-11', 1_000_000)), [sent])).toEqual(MONTHS);
      const lost = interest(bills(put('2026-02-08', 1_000_000)));
      expect(lost.map(([day]) => day)).toEqual(MONTHS.map(([day]) => day));
      expect(lost[1]?.[1]).toBe(27 * PER_DAY);
    });

    it('is known by its holdings too, however few days there are, and cash beside them changes nothing', () => {
      const few = bills().slice(0, 20);
      const held = [holding('2026-01-10', NAME, '912797AA1', 900, 99), holding('2026-01-10', NAME, 'SPAXX', 10_900, 1)];
      expect(interest(few)).toEqual([]);
      expect(interest(few, [], held)).toEqual([['2026-01-20', 19 * PER_DAY]]);
      expect(interest(few, [], [...held, holding('2026-01-10', NAME, 'EXMP', 500, 100)])).toEqual([]);
    });

    it('takes off the interest that has rows, whichever month they are dated in', () => {
      const paid = (day: string, cents: number) =>
        entry({ day, merchant: 'Interest', amountCents: -cents, kind: INCOME, account: NAME });
      const held = [holding('2026-01-10', NAME, '912797AA1', 1_000, 100)];
      expect(interest(bills(), [paid('2026-02-02', 5_000)], held)).toEqual([
        ['2026-01-31', 30 * PER_DAY],
        ['2026-02-28', 23 * PER_DAY],
        ['2026-03-31', 31 * PER_DAY],
      ]);
      // An account known by its growth alone has none of its own.
      expect(interest(bills(), [paid('2026-02-02', 5_000)])).toEqual([]);
    });

    it('is no account of notes, bonds or their funds, whose price moves', () => {
      const few = bills().slice(0, 20);
      for (const security of ['TLT', 'IEF', '91282CAA1'])
        expect(interest(few, [], [holding('2026-01-10', NAME, security, 1_000, 100)])).toEqual([]);
    });

    it('is no CD and no retirement account', () => {
      const held = [holding('2026-01-10', NAME, '912797AA1', 1_000, 100)];
      for (const kind of ['retirement_401k', 'roth_ira', 'stock_plan'] as const)
        expect(
          interest(
            bills().map((point) => ({ ...point, kind })),
            [],
            held,
          ),
        ).toEqual([]);
      const cd = bills().map((point) => ({ ...point, account: 'Example Certificate of Deposit' }));
      expect(interest(cd)).toEqual([]);
    });
  });
});

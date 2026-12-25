/**
 * Daily account holdings end to end in workerd: ReplaceAccountHoldings over the LedgerFeed service binding, paginated
 * QueryAccountHoldings over the owner API, and 100x unit-count anomaly rejection. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rejection, startHarness, type Harness } from './harness.ts';

const DAY = 86_400_000;
const TODAY = Date.now();
const ago = (count: number) => new Date(TODAY - count * DAY).toISOString().slice(0, 10);

let h: Harness;

beforeEach(async () => {
  h = await startHarness();
});

afterEach(async () => {
  await h.dispose();
});

describe('daily account holdings', () => {
  it('replaces a range idempotently, paginates QueryAccountHoldings, and rejects 100x unit-count anomalies', async () => {
    const startDay = ago(5);
    const endDay = ago(1);
    await h.replaceAccountBalances({
      start_day: startDay,
      end_day: endDay,
      balances: [
        {
          day: ago(3),
          account: 'Example Treasury',
          account_ending: '0077',
          kind: 'investment',
          balance_cents: 1_000_000,
        },
      ],
    });
    const first = {
      start_day: startDay,
      end_day: endDay,
      holdings: [
        {
          day: ago(4),
          account: 'Example Stock Plan (0042)',
          account_ending: '',
          security: 'exmp',
          units_micros: '100000000',
          price_micros: '150000000',
        },
        {
          day: ago(3),
          account: 'Example Treasury',
          account_ending: '0077',
          security: 'EXBILL',
          units_micros: '100000000',
          price_micros: '99500000',
        },
        {
          day: ago(2),
          account: '',
          account_ending: '',
          security: 'EXIDX',
          units_micros: '25500000',
          price_micros: '200000000',
        },
      ],
    };
    expect(await h.replaceAccountHoldings(first)).toEqual({ holding_count: 3, changed_count: 0 });
    expect(await h.replaceAccountHoldings(first)).toEqual({ holding_count: 3, changed_count: 0 });
    // Update one price -> changed_count === 1
    const updated = {
      ...first,
      holdings: [first.holdings[0], { ...first.holdings[1], price_micros: '99600000' }, first.holdings[2]],
    };
    expect(await h.replaceAccountHoldings(updated)).toEqual({ holding_count: 3, changed_count: 1 });

    // Paginated read back (pageSize = 2)
    const page1 = await h.api.queryAccountHoldings({ name: 'ledger', startDay, endDay, pageSize: 2 });
    expect(page1.holdings).toHaveLength(2);
    expect(page1.nextPageToken).not.toBe('');
    const page2 = await h.api.queryAccountHoldings({
      name: 'ledger',
      startDay,
      endDay,
      pageSize: 2,
      pageToken: page1.nextPageToken,
    });
    expect(page2.holdings).toHaveLength(1);
    expect(page2.nextPageToken).toBe('');
    expect([...page1.holdings, ...page2.holdings]).toMatchObject([
      {
        day: ago(4),
        account: 'Example Stock Plan',
        accountEnding: '0042',
        security: 'EXMP',
        unitsMicros: '100000000',
        priceMicros: '150000000',
      },
      {
        day: ago(3),
        account: 'Example Treasury',
        accountEnding: '0077',
        security: 'EXBILL',
        unitsMicros: '100000000',
        priceMicros: '99600000',
      },
      {
        day: ago(2),
        account: '',
        accountEnding: '',
        security: 'EXIDX',
        unitsMicros: '25500000',
        priceMicros: '200000000',
      },
    ]);

    // Guard #1a: 100x Treasury face-value anomaly vs same-day $10,000 balance is refused and leaves live rows untouched
    const anomalousBalance = {
      start_day: ago(3),
      end_day: ago(3),
      holdings: [
        {
          day: ago(3),
          account: 'Example Treasury',
          account_ending: '0077',
          security: 'EXBILL',
          units_micros: '10000000000',
          price_micros: '99500000',
        },
      ],
    };
    expect(await rejection(h.replaceAccountHoldings(anomalousBalance))).toMatchObject({
      message: 'holdings: unit_count_anomaly',
    });

    // Guard #1b: 100x day-over-day unit-count jump vs prior stored day is refused
    const anomalousJump = {
      start_day: ago(1),
      end_day: ago(1),
      holdings: [
        {
          day: ago(1),
          account: 'Example Treasury',
          account_ending: '0077',
          security: 'EXBILL',
          units_micros: '10000000000',
          price_micros: '99600000',
        },
      ],
    };
    expect(await rejection(h.replaceAccountHoldings(anomalousJump))).toMatchObject({
      message: 'holdings: unit_count_anomaly',
    });

    // Guard #2: Unpriced positive holding (units > 0, price == 0) is refused
    expect(
      await rejection(
        h.replaceAccountHoldings({
          start_day: ago(1),
          end_day: ago(1),
          holdings: [
            {
              day: ago(1),
              account: 'Example 401k',
              account_ending: '0099',
              security: 'EXAMPLE COLLECTIVE TARGET TRUST 2060',
              units_micros: '250500000',
              price_micros: '0',
            },
          ],
        }),
      ),
    ).toMatchObject({ message: 'holdings: unpriced_holding' });

    // Guard #3: Multi-day range carrying only a single day or omitting stored days is refused (preserves prior days)
    expect(
      await rejection(
        h.replaceAccountHoldings({
          start_day: ago(4),
          end_day: ago(1),
          holdings: [
            {
              day: ago(1),
              account: 'Example Treasury',
              account_ending: '0077',
              security: 'EXBILL',
              units_micros: '100000000',
              price_micros: '99600000',
            },
          ],
        }),
      ),
    ).toMatchObject({ message: 'holdings: range_would_drop_days' });
    expect(
      await rejection(
        h.replaceAccountHoldings({
          start_day: ago(4),
          end_day: ago(1),
          holdings: [
            {
              day: ago(4),
              account: 'Example Stock Plan',
              account_ending: '0042',
              security: 'EXMP',
              units_micros: '100000000',
              price_micros: '150000000',
            },
            {
              day: ago(1),
              account: 'Example Treasury',
              account_ending: '0077',
              security: 'EXBILL',
              units_micros: '100000000',
              price_micros: '99600000',
            },
          ],
        }),
      ),
    ).toMatchObject({ message: 'holdings: range_would_drop_days' });

    // Guard #4: Same-name multi-mask account omitting account_ending is refused without leaking account name
    await h.replaceAccountBalances({
      start_day: ago(1),
      end_day: ago(1),
      balances: [
        {
          day: ago(1),
          account: 'Example Brokerage',
          account_ending: '1111',
          kind: 'investment',
          balance_cents: 2_000_000,
        },
        {
          day: ago(1),
          account: 'Example Brokerage',
          account_ending: '2222',
          kind: 'investment',
          balance_cents: 3_000_000,
        },
      ],
    });
    const ambiguous = await rejection(
      h.replaceAccountHoldings({
        start_day: ago(1),
        end_day: ago(1),
        holdings: [
          {
            day: ago(1),
            account: 'Example Brokerage',
            account_ending: '',
            security: 'EXIDX',
            units_micros: '100000000',
            price_micros: '200000000',
          },
        ],
      }),
    );
    expect(ambiguous).toMatchObject({ message: 'holdings: ambiguous_account' });
    expect((ambiguous as Error).message).not.toContain('Example Brokerage');

    // Stored rows remain unchanged after all refused calls
    const afterRefusal = await h.api.queryAccountHoldings({ name: 'ledger', startDay, endDay });
    expect(afterRefusal.holdings).toHaveLength(3);

    // Single-day snapshot with explicit mask succeeds and keeps all prior days intact
    expect(
      await h.replaceAccountHoldings({
        start_day: ago(1),
        end_day: ago(1),
        holdings: [
          {
            day: ago(1),
            account: 'Example Brokerage',
            account_ending: '1111',
            security: 'EXIDX',
            units_micros: '100000000',
            price_micros: '200000000',
          },
        ],
      }),
    ).toEqual({ holding_count: 1, changed_count: 0 });
    const afterDayOne = await h.api.queryAccountHoldings({ name: 'ledger', startDay, endDay });
    expect(afterDayOne.holdings).toHaveLength(4);
  });
});

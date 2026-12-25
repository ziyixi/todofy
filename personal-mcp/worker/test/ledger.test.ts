/** The ledger's hand-over tools (src/ledger.ts) against a stand-in for the money app. Every row is invented. */
import type {
  LedgerFeedService,
  ReplaceAccountBalancesRequest,
  ReplaceAccountHoldingsRequest,
  ReplaceLedgerDaysRequest,
  ReplaceNetWorthDaysRequest,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { expect, it } from 'vitest';
import { registerLedgerTools } from '../src/ledger.ts';
import { createToolCaller, listTools } from './harness.ts';

const RENT = {
  id: 'tx_1',
  date: '2026-12-01',
  name: '示例房租',
  amount: 1200,
  type: 'REGULAR',
  category: '房租',
  parent_category: '住',
  account: '日常',
  account_mask: '0011',
};
const PAY = { id: 'tx_2', date: '2026-12-02', name: '示例工资', amount: -3000.1, type: 'INCOME', account: '日常' };
const SAVED = {
  id: 'tx_3',
  date: '2026-12-02',
  name: '  ',
  amount: 500.29,
  type: 'INTERNAL_TRANSFER',
  account: '日常',
  isPending: true,
  isExcluded: true,
};
const CALL = {
  start_day: '2026-12-01',
  end_day: '2026-12-14',
  totals: { transactionsCount: 3, totalIncome: 3000.1, totalSpent: 1200 },
  transactions: [RENT, PAY, SAVED],
};

/** The money app: what it was given, and an answer or a refusal thrown as its entrypoint throws one. */
function moneyApp(refusal?: string) {
  const seen: (
    | ReplaceLedgerDaysRequest
    | ReplaceNetWorthDaysRequest
    | ReplaceAccountBalancesRequest
    | ReplaceAccountHoldingsRequest
  )[] = [];
  const take = <T>(input: (typeof seen)[number], answer: T): Promise<T> => {
    seen.push(input);
    return refusal === undefined ? Promise.resolve(answer) : Promise.reject(new Error(refusal));
  };
  const feed: LedgerFeedService = {
    replaceLedgerDays: (input) =>
      take(input, {
        transaction_count: input.transactions.length,
        missing_range: { start_day: '2026-11-20', end_day: '2026-11-22' },
      }),
    replaceNetWorthDays: (input) => take(input, { day_count: input.net_worth_days.length, changed_day_count: 0 }),
    replaceAccountBalances: (input) => take(input, { balance_count: input.balances.length, changed_count: 0 }),
    replaceAccountHoldings: (input) => take(input, { holding_count: input.holdings.length, changed_count: 0 }),
  };
  return {
    seen,
    tool: createToolCaller('ledger', (server) => {
      registerLedgerTools(server, { MONEY_FEED: feed });
    }),
  };
}

it('offers four repeatable writes, for the ledger alone', async () => {
  const { MONEY_FEED } = { MONEY_FEED: {} as LedgerFeedService };
  const tools = await listTools('ledger', (server) => {
    registerLedgerTools(server, { MONEY_FEED });
  });
  expect(tools.map((tool) => [tool.name, tool.annotations])).toEqual(
    ['ledger_replace_days', 'ledger_replace_net_worth', 'ledger_replace_balances', 'ledger_replace_holdings'].map(
      (name) => [name, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }],
    ),
  );
});

it('hands rows over as the finance app has them, in exact cents', async () => {
  const { seen, tool } = moneyApp();
  const reply = await tool('ledger_replace_days', CALL);
  expect(reply.result?.structuredContent).toEqual({
    transaction_count: 3,
    missing_range: { start_day: '2026-11-20', end_day: '2026-11-22' },
  });
  expect(seen).toEqual([
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      totals: { transaction_count: 3, income_cents: 300_010, spending_cents: 120_000 },
      transactions: [
        expect.objectContaining({ key: 'tx_1', amount_cents: 120_000, kind: 'spending', account_ending: '0011' }),
        expect.objectContaining({ key: 'tx_2', amount_cents: -300_010, kind: 'income', merchant: '示例工资' }),
        expect.objectContaining({
          key: 'tx_3',
          amount_cents: 50_029,
          kind: 'transfer',
          merchant: '（无名称）',
          pending: true,
          excluded: true,
        }),
      ],
    },
  ]);
});

it('says that an account has no name when the finance app gives none', async () => {
  const { seen, tool } = moneyApp();
  const transactions = [{ ...PAY, account: undefined }, { ...SAVED, account: ' ' }, RENT];
  await tool('ledger_replace_days', { ...CALL, transactions });
  expect(seen).toMatchObject([
    { transactions: [{ account: '（无名称）' }, { account: '（无名称）' }, { account: '日常' }] },
  ]);
});

it('gives an account one name, whatever spaces and unreadable characters came with it', async () => {
  const { seen, tool } = moneyApp();
  const transactions = [
    { ...RENT, account: 'Example\u00A0Card' },
    { ...PAY, account: 'Example Card' },
    { ...SAVED, account: 'Example  Card\uFFFD\uFFFD' },
  ];
  await tool('ledger_replace_days', { ...CALL, transactions });
  expect(seen).toMatchObject([{ transactions: transactions.map(() => ({ account: 'Example Card' })) }]);
});

it('takes a total of income that keeps the rows’ sign', async () => {
  const { seen, tool } = moneyApp();
  await tool('ledger_replace_days', { ...CALL, totals: { ...CALL.totals, totalIncome: -3000.1 } });
  expect(seen).toMatchObject([{ totals: { income_cents: 300_010 } }]);
});

it('hands net worth over by day', async () => {
  const { seen, tool } = moneyApp();
  const days = [{ date: '2026-12-01', assets: 1000.5, debt: 20.05 }];
  const reply = await tool('ledger_replace_net_worth', { start_day: '2026-12-01', end_day: '2026-12-14', days });
  expect(reply.result?.structuredContent).toEqual({ day_count: 1, changed_day_count: 0 });
  expect(seen).toMatchObject([{ net_worth_days: [{ day: '2026-12-01', assets_cents: 100_050, debts_cents: 2005 }] }]);
});

it('hands daily account balances over in integer cents, supports loan and empty account name/mask', async () => {
  const { seen, tool } = moneyApp();
  const balances = [
    {
      date: '2026-12-01',
      account: 'Example\u00A0Stock\uFFFDPlan',
      account_mask: '0042',
      kind: 'stock_plan',
      balance: 12345.67,
    },
    { date: '2026-12-02', account: '', kind: 'retirement_401k', balance: 50000 },
    { date: '2026-12-02', account: 'Example Auto Loan', account_mask: '0088', kind: 'loan', balance: 18500.25 },
  ];
  const reply = await tool('ledger_replace_balances', { start_day: '2026-12-01', end_day: '2026-12-14', balances });
  expect(reply.result?.structuredContent).toEqual({ balance_count: 3, changed_count: 0 });
  expect(seen).toEqual([
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      balances: [
        {
          day: '2026-12-01',
          account: 'Example Stock Plan',
          account_ending: '0042',
          kind: 'stock_plan',
          balance_cents: 1_234_567,
        },
        {
          day: '2026-12-02',
          account: '',
          kind: 'retirement_401k',
          balance_cents: 5_000_000,
        },
        {
          day: '2026-12-02',
          account: 'Example Auto Loan',
          account_ending: '0088',
          kind: 'loan',
          balance_cents: 1_850_025,
        },
      ],
    },
  ]);
});

it('refuses invalid balance inputs before reaching the money app', async () => {
  const { seen, tool } = moneyApp();
  const badCalls = [
    { start_day: '2026-12-01', end_day: '2026-12-14', balances: [] },
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      balances: [{ date: '2026-12-01', account: 'Example', kind: 'unknown', balance: 100 }],
    },
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      balances: [{ date: '2026-12-01', account: 'Example', kind: 'credit_card', balance: 100 }],
    },
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      balances: [{ date: '2026-12-01', account: 'Example', kind: 'checking', balance: 1.005 }],
    },
  ];
  for (const input of badCalls) {
    const reply = await tool('ledger_replace_balances', input);
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  }
  expect(seen).toEqual([]);
});

it('hands daily account holdings over in exact fixed-point micros and derives unit price from value for tickerless funds', async () => {
  const { seen, tool } = moneyApp();
  const longFundName = 'Example Institutional Target Retirement 2060 Collective Trust Fund Class M';
  const holdings = [
    {
      date: '2026-12-01',
      account: 'Example\u00A0Stock\uFFFDPlan',
      account_mask: '0042',
      security: ' exmp ',
      quantity: 123.456789,
      price: 185.42,
    },
    {
      date: '2026-12-01',
      account: 'Example 401k',
      account_mask: '0099',
      security: longFundName,
      quantity: 250.5,
      price: 0,
      value: 50100,
    },
    {
      date: '2026-12-02',
      account: '',
      security: 'exidx',
      quantity: 0,
      price: 0,
    },
  ];
  const reply = await tool('ledger_replace_holdings', { start_day: '2026-12-01', end_day: '2026-12-02', holdings });
  expect(reply.result?.structuredContent).toEqual({ holding_count: 3, changed_count: 0 });
  expect(seen).toEqual([
    {
      start_day: '2026-12-01',
      end_day: '2026-12-02',
      holdings: [
        {
          day: '2026-12-01',
          account: 'Example Stock Plan',
          account_ending: '0042',
          security: 'EXMP',
          units_micros: '123456789',
          price_micros: '185420000',
        },
        {
          day: '2026-12-01',
          account: 'Example 401k',
          account_ending: '0099',
          security: longFundName.toUpperCase(),
          units_micros: '250500000',
          price_micros: '200000000',
        },
        {
          day: '2026-12-02',
          account: '',
          security: 'EXIDX',
          units_micros: '0',
          price_micros: '0',
        },
      ],
    },
  ]);
});

it('refuses unpriced positive holdings before reaching the money app with UNPRICED_HOLDING', async () => {
  const { seen, tool } = moneyApp();
  const reply = await tool('ledger_replace_holdings', {
    start_day: '2026-12-01',
    end_day: '2026-12-01',
    holdings: [
      {
        date: '2026-12-01',
        account: 'Example 401k',
        account_mask: '0099',
        security: 'EXAMPLE TARGET TRUST',
        quantity: 250.5,
        price: 0,
      },
    ],
  });
  expect(reply.result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'UNPRICED_HOLDING' } },
  });
  expect(seen).toEqual([]);
});

it('refuses invalid holding inputs before reaching the money app', async () => {
  const { seen, tool } = moneyApp();
  const badCalls = [
    { start_day: '2026-12-01', end_day: '2026-12-14', holdings: [] },
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      holdings: [{ date: '2026-12-01', account: 'Example', security: '   ', quantity: 10, price: 100 }],
    },
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      holdings: [{ date: '2026-12-01', account: 'Example', security: 'EXMP', quantity: -1, price: 100 }],
    },
    {
      start_day: '2026-12-01',
      end_day: '2026-12-14',
      holdings: [{ date: '2026-12-01', account: 'Example', security: 'EXMP', quantity: 1.1234567, price: 100 }],
    },
  ];
  for (const input of badCalls) {
    const reply = await tool('ledger_replace_holdings', input);
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  }
  expect(seen).toEqual([]);
});

it.each([
  ['an account number', { transactions: [{ ...RENT, account_mask: '000000000011' }] }],
  ['a fraction of a cent', { transactions: [{ ...RENT, amount: 1.005 }] }],
  ['another kind of row', { transactions: [{ ...RENT, type: 'HOLDING' }] }],
  ['no totals', { totals: undefined }],
])('refuses %s before the money app sees it', async (_, change) => {
  const { seen, tool } = moneyApp();
  const reply = await tool('ledger_replace_days', { ...CALL, ...change });
  expect(reply.error ?? reply.result?.isError).toBeTruthy();
  expect(seen).toEqual([]);
});

it('answers a refusal with its code and what to do, and nothing of the ledger or the error', async () => {
  const differs = await moneyApp('spending_differs').tool('ledger_replace_days', CALL);
  expect(differs.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'SPENDING_DIFFERS' } } });
  const holdingCall = {
    start_day: '2026-12-01',
    end_day: '2026-12-01',
    holdings: [
      { date: '2026-12-01', account: 'Example', account_mask: '0042', security: 'EXMP', quantity: 1, price: 10 },
    ],
  };
  for (const [wireCode, expectedCode] of [
    ['ambiguous_account', 'AMBIGUOUS_ACCOUNT'],
    ['unpriced_holding', 'UNPRICED_HOLDING'],
    ['range_would_drop_days', 'RANGE_WOULD_DROP_DAYS'],
    ['unit_count_anomaly', 'UNIT_COUNT_ANOMALY'],
  ] as const) {
    const reply = await moneyApp(wireCode).tool('ledger_replace_holdings', holdingCall);
    expect(reply.result, wireCode).toMatchObject({
      isError: true,
      structuredContent: { error: { code: expectedCode } },
    });
  }
  const broken = await moneyApp('示例房租 1200').tool('ledger_replace_days', CALL);
  expect(broken.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'LEDGER_UNAVAILABLE' } } });
  expect(JSON.stringify([differs, broken])).not.toMatch(/房租|1200/);
});

/**
 * The ledger's hand-over: the assistant, which alone can read the owner's finance app, gives the money app the
 * transactions and the net worth of some days (LedgerFeed, proto money.feed.v1, props.source "personal-mcp"). For the
 * ledger only; no other kind of data goes this way. The inputs keep the finance app's own field names and decimal
 * dollars, so the assistant copies and works nothing out; here they become the contract's integer cents. The money app
 * adds the rows up itself and refuses a call that differs from the source's totals. Nothing here reads the ledger back,
 * and no answer or refusal carries an amount, a merchant or an account.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import {
  ReplaceLedgerDaysRequestSchema,
  ReplaceLedgerDaysResponseSchema,
  ReplaceNetWorthDaysRequestSchema,
  ReplaceNetWorthDaysResponseSchema,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type {
  ErrorCode,
  LedgerFeedService,
  LedgerTransaction_Kind,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { z } from 'zod';
import { contractAnswer, request, response, type Refusal } from './contract-tools.ts';

export interface LedgerToolEnv {
  /** The money app's LedgerFeed, props {source: "personal-mcp"}. */
  MONEY_FEED: LedgerFeedService;
}

const MAX_TRANSACTIONS = 500;
const MAX_WORTH_DAYS = 400;
/** The contract's cents are int32. */
const MOST_CENTS = 2 ** 31 - 1;

const ONCE_MORE =
  'If this call was the second try, stop: report the code and leave it to the next daily run, which covers these days again.';
/** The app's refusals (ErrorCode wire names), each with its own fixed message. Nothing was stored. */
const REFUSALS: Readonly<Record<ErrorCode, Refusal>> = {
  invalid_input: {
    code: 'INVALID_INPUT',
    message: 'The money app refused this input. Repeating it unchanged fails the same way.',
  },
  day_outside_range: {
    code: 'DAY_OUTSIDE_RANGE',
    message: `A date lies outside start_day to end_day. Read the same range again and call once more. ${ONCE_MORE}`,
  },
  duplicate_key: {
    code: 'DUPLICATE_KEY',
    message: `The same id or date came twice, as when a page was read twice. Read every page again and call once more. ${ONCE_MORE}`,
  },
  count_differs: {
    code: 'COUNT_DIFFERS',
    message: `The number of rows is not transactionsCount: a page is missing, or the totals were read for other days. Read every page and the totals again and call once more. ${ONCE_MORE}`,
  },
  income_differs: {
    code: 'INCOME_DIFFERS',
    message: `The INCOME rows do not add up to totalIncome: an amount or a type was not copied as it is. Read the days again and call once more. ${ONCE_MORE}`,
  },
  spending_differs: {
    code: 'SPENDING_DIFFERS',
    message: `The REGULAR rows do not add up to totalSpent: an amount or a type was not copied as it is. Read the days again and call once more. ${ONCE_MORE}`,
  },
  too_few: {
    code: 'TOO_FEW',
    message:
      'These days would lose more than half of what the ledger holds, so it was left as it is. The finance app probably answered in part. Do not try again today.',
  },
  unavailable: {
    code: 'LEDGER_UNAVAILABLE',
    message: `The money app could not take the call. Repeat it unchanged once. ${ONCE_MORE}`,
  },
};
const FAILED: Refusal = {
  code: 'LEDGER_UNAVAILABLE',
  message: `Could not reach the money app. Repeat the same call once. ${ONCE_MORE}`,
};

const ledgerAnswer = (action: () => Promise<Record<string, unknown>>): Promise<CallToolResult> =>
  contractAnswer(action, REFUSALS, FAILED);

const day = z.string().regex(/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/, 'Use a calendar day: YYYY-MM-DD.');
const dollars = z
  .number()
  .refine(
    (value) =>
      Math.abs(value * 100 - Math.round(value * 100)) < 0.001 && Math.abs(Math.round(value * 100)) <= MOST_CENTS,
    'Give US dollars as the finance app has them, with at most two decimals.',
  );
const cents = (value: number): number => Math.round(value * 100);

const KINDS: Readonly<Record<'REGULAR' | 'INCOME' | 'INTERNAL_TRANSFER', LedgerTransaction_Kind>> = {
  REGULAR: 'spending',
  INCOME: 'income',
  INTERNAL_TRANSFER: 'transfer',
};

const transaction = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
  date: day,
  name: z.string().max(1000),
  amount: dollars.describe('As it is, the sign included: positive leaves the account.'),
  type: z.enum(['REGULAR', 'INCOME', 'INTERNAL_TRANSFER']),
  category: z.string().max(80).default('').describe('The category’s name; leave it out when there is none.'),
  parent_category: z.string().max(80).default('').describe('The name of the group that holds it, when it has one.'),
  account: z.string().min(1).max(80).describe('The account’s name.'),
  account_mask: z
    .string()
    .regex(/^[A-Za-z0-9]{0,8}$/)
    .default('')
    .describe(
      'The account’s mask as it is; leave it out when there is none. It tells accounts of the same name apart.',
    ),
  isPending: z.boolean().default(false).describe('Leave it out when false.'),
  isExcluded: z.boolean().default(false).describe('Leave it out when false.'),
});

/** The contract's row; a name is cut to the length the ledger keeps, and one the source left empty is said to be so. */
function row(entry: z.infer<typeof transaction>) {
  return {
    key: entry.id,
    day: entry.date,
    merchant: entry.name.trim().slice(0, 200) || '（无名称）',
    amount_cents: cents(entry.amount),
    kind: KINDS[entry.type],
    category: entry.category,
    parent_category: entry.parent_category,
    account: entry.account,
    account_ending: entry.account_mask,
    pending: entry.isPending,
    excluded: entry.isExcluded,
  };
}

const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const PRIVATE =
  'Only in the daily finance check, or when the owner asks: the rows are the owner’s private ledger, so put none of them in a message, a report or another tool.';

export function registerLedgerTools(server: McpServer, env: LedgerToolEnv): void {
  server.registerTool(
    'ledger_replace_days',
    {
      title: 'Hand the ledger of some days to the money app',
      description: `Make the money app’s ledger (钱的流向) of the days start_day to end_day exactly what the finance app has now. Those days are replaced whole, so a repeated call changes nothing. Daily: from 13 days ago to today (Pacific). Read every page of the finance app’s transactions of exactly these days with no other filter, pending, excluded and transfers included, and its totals for the same days in a separate call; copy each row’s fields as they are and work nothing out. The app adds the rows up itself and stores nothing when they differ from the totals. At most ${String(MAX_TRANSACTIONS)} rows and 93 days a call: split a longer range. An answer with a missing_range names older days the ledger never received: hand those over next, once. ${PRIVATE}`,
      inputSchema: z.strictObject({
        start_day: day,
        end_day: day,
        totals: z
          .strictObject({
            transactionsCount: z.number().int().min(0),
            totalIncome: dollars,
            totalSpent: dollars,
          })
          .describe('The finance app’s own totals of these days, never added up from the rows.'),
        transactions: z.array(transaction).max(MAX_TRANSACTIONS),
      }),
      annotations: WRITES,
    },
    ({ start_day, end_day, totals, transactions }) =>
      ledgerAnswer(async () =>
        response(
          ReplaceLedgerDaysResponseSchema,
          await env.MONEY_FEED.replaceLedgerDays(
            request(ReplaceLedgerDaysRequestSchema, {
              start_day,
              end_day,
              transactions: transactions.map(row),
              totals: {
                transaction_count: totals.transactionsCount,
                // Income arrives, so a total that keeps the rows' sign is negative; the contract's is positive.
                income_cents: Math.abs(cents(totals.totalIncome)),
                spending_cents: cents(totals.totalSpent),
              },
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    'ledger_replace_net_worth',
    {
      title: 'Hand the net worth of some days to the money app',
      description: `Make the net worth the money app (钱的流向) holds for the days start_day to end_day exactly these days, as the finance app’s net worth history has them: everything owned and everything owed, copied as they are; leave a day without values out. Daily: the same days as ledger_replace_days. For months long past a month’s last day is enough. At most ${String(MAX_WORTH_DAYS)} days a call. The finance app has no total to check these by: changed_day_count says how many of these days held another value before. A few of the newest are normal. More than three mean that a number was copied wrongly, now or before: read the days again and call once more. ${PRIVATE}`,
      inputSchema: z.strictObject({
        start_day: day,
        end_day: day,
        days: z
          .array(z.strictObject({ date: day, assets: dollars, debt: dollars }))
          .min(1)
          .max(MAX_WORTH_DAYS),
      }),
      annotations: WRITES,
    },
    ({ start_day, end_day, days }) =>
      ledgerAnswer(async () =>
        response(
          ReplaceNetWorthDaysResponseSchema,
          await env.MONEY_FEED.replaceNetWorthDays(
            request(ReplaceNetWorthDaysRequestSchema, {
              start_day,
              end_day,
              net_worth_days: days.map(({ date, assets, debt }) => ({
                day: date,
                assets_cents: cents(assets),
                debts_cents: Math.abs(cents(debt)),
              })),
            }),
          ),
        ),
      ),
  );
}

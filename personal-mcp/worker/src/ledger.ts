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
  ReplaceAccountBalancesRequestSchema,
  ReplaceAccountBalancesResponseSchema,
  ReplaceAccountHoldingsRequestSchema,
  ReplaceAccountHoldingsResponseSchema,
  ReplaceLedgerDaysRequestSchema,
  ReplaceLedgerDaysResponseSchema,
  ReplaceNetWorthDaysRequestSchema,
  ReplaceNetWorthDaysResponseSchema,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type {
  AccountKind,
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
const MAX_BALANCE_ENTRIES = 2000;
const MAX_HOLDING_ENTRIES = 2000;
/** The contract's cents are int32. */
const MOST_CENTS = 2 ** 31 - 1;
/** Exact fixed-point micros ceiling (10^6 scale, <= 15 digits, safely within JS safe integers). */
const MOST_MICROS = 999_999_999_999_999;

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
  ambiguous_account: {
    code: 'AMBIGUOUS_ACCOUNT',
    message:
      'Multiple accounts share this name and account_mask was omitted. Read the accounts list to map account_id to mask, fill account_mask on every holding, and call once more.',
  },
  unpriced_holding: {
    code: 'UNPRICED_HOLDING',
    message:
      'A holding with positive quantity had zero unit price. Pass a positive price or total position value so unit price can be derived, or skip unpriced holdings (and omit a 401(k) account if most of its positions lack prices).',
  },
  range_would_drop_days: {
    code: 'RANGE_WOULD_DROP_DAYS',
    message:
      'A multi-day range carried only a single day or omitted stored historical days, which would delete prior snapshots. For daily snapshots always set start_day and end_day to the exact snapshot date.',
  },
  unit_count_anomaly: {
    code: 'UNIT_COUNT_ANOMALY',
    message:
      'Nothing was stored: the quantity times the price of a holding is about 100 times what the account is worth, or 100 times more or less than when that holding was last handed over in the two weeks before. It is mostly a Treasury bill whose quantity is its face value in dollars. Leave out only the holdings like that, hand over all others and never change a quantity. Call once more.',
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

/** Converts a non-negative finite number with <= 6 decimals into exact fixed-point micros without float drift. */
function decimalToMicros(value: number): string | null {
  if (!Number.isFinite(value) || value < 0) return null;
  const text = value.toString();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const [whole = '0', frac = ''] = text.split('.');
    if (frac.length > 6) return null;
    const scaled = Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'));
    return Number.isSafeInteger(scaled) && scaled >= 0 && scaled <= MOST_MICROS ? String(scaled) : null;
  }
  const scaled = Math.round(value * 1_000_000);
  if (Math.abs(value * 1_000_000 - scaled) >= 0.001) return null;
  return Number.isSafeInteger(scaled) && scaled >= 0 && scaled <= MOST_MICROS ? String(scaled) : null;
}

const microNumber = z
  .number()
  .refine(
    (value) => decimalToMicros(value) !== null,
    'Give a non-negative decimal number with at most six decimal places.',
  );

const KINDS: Readonly<Record<'REGULAR' | 'INCOME' | 'INTERNAL_TRANSFER', LedgerTransaction_Kind>> = {
  REGULAR: 'spending',
  INCOME: 'income',
  INTERNAL_TRANSFER: 'transfer',
};

const ACCOUNT_KINDS = [
  'checking',
  'savings',
  'credit',
  'cd',
  'investment',
  'hsa',
  'stock_plan',
  'retirement_401k',
  'roth_ira',
  'loan',
  'other',
] as const satisfies readonly AccountKind[];

const balanceEntry = z.strictObject({
  date: day,
  account: z.string().max(80).default(''),
  account_mask: z
    .string()
    .regex(/^[A-Za-z0-9]{0,8}$/)
    .default('')
    .describe('Tells accounts of the same name apart.'),
  kind: z.enum(ACCOUNT_KINDS),
  balance: dollars.describe('Daily balance in US dollars as the finance app shows it.'),
});

const holdingEntry = z.strictObject({
  date: day,
  account: z.string().max(80).default(''),
  account_mask: z
    .string()
    .regex(/^[A-Za-z0-9]{0,8}$/)
    .default('')
    .describe(
      'Tells accounts of the same name apart; required when multiple accounts share a name (map from accounts list).',
    ),
  security: z
    .string()
    .min(1)
    .max(120)
    .refine((value) => value.trim().length > 0, 'Give a ticker symbol, CUSIP, fund name or security identifier.'),
  quantity: microNumber.describe('Exact share or unit quantity (up to 6 decimal places, non-negative).'),
  price: microNumber.describe(
    'Unit price in US dollars (up to 6 decimal places, non-negative). If 0 for a tickerless fund, pass positive value or skip the unpriced holding.',
  ),
  value: microNumber
    .optional()
    .describe(
      'Optional total position value in US dollars (up to 6 decimal places); when price is 0 and quantity > 0, unit price is derived exactly as value / quantity.',
    ),
});

/** Resolves effective unit price in fixed-point micros, deriving from total position value when price is 0. */
function effectiveHoldingPriceMicros(entry: z.infer<typeof holdingEntry>): string | null {
  const price = decimalToMicros(entry.price);
  if (price === null) return null;
  if (entry.quantity === 0 || entry.price > 0) return price;
  if (entry.value === undefined || entry.value <= 0) return null;
  const qtyMicros = decimalToMicros(entry.quantity);
  const valMicros = decimalToMicros(entry.value);
  if (qtyMicros === null || valMicros === null) return null;
  const qty = BigInt(qtyMicros);
  const val = BigInt(valMicros);
  if (qty <= 0n || val <= 0n) return null;
  const derived = (val * 1_000_000n + qty / 2n) / qty;
  return derived > 0n && derived <= BigInt(MOST_MICROS) ? derived.toString() : null;
}

const transaction = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
  date: day,
  name: z.string().max(1000),
  amount: dollars.describe('As it is, the sign included: positive leaves the account.'),
  type: z.enum(['REGULAR', 'INCOME', 'INTERNAL_TRANSFER']),
  category: z.string().max(80).default(''),
  parent_category: z.string().max(80).default('').describe('The group that holds it.'),
  account: z.string().max(80).default(''),
  account_mask: z
    .string()
    .regex(/^[A-Za-z0-9]{0,8}$/)
    .default('')
    .describe('Tells accounts of the same name apart.'),
  isPending: z.boolean().default(false),
  isExcluded: z.boolean().default(false),
});

/**
 * A name as the ledger keeps it. The finance app has non-breaking spaces and characters it could not read in some
 * account names, and an assistant may copy them or not: one account must not become two. One left empty is said to be
 * so; an account the owner no longer has linked can come without its name.
 */
const nameOf = (text: string): string => text.replace(/[\s\uFFFD]+/gu, ' ').trim() || '（无名称）';
/** Daily account balances allow empty account names and normalize whitespace/U+FFFD identically to file import. */
const balanceAccountOf = (text: string): string => text.replace(/[\s\uFFFD]+/gu, ' ').trim();

/** The contract's row; a merchant's name is cut to the length the ledger keeps. */
function row(entry: z.infer<typeof transaction>) {
  return {
    key: entry.id,
    day: entry.date,
    merchant: nameOf(entry.name).slice(0, 200),
    amount_cents: cents(entry.amount),
    kind: KINDS[entry.type],
    category: entry.category,
    parent_category: entry.parent_category,
    account: nameOf(entry.account),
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
      description:
        "Make the money app's ledger of these days exactly what the finance app has. Read all its transactions of these days with no filter, and its totals in a separate call, and copy both as they are. A difference stores nothing. At most 93 days and 500 rows a call. missing_range: hand those days over next, once." +
        ' ' +
        PRIVATE,
      inputSchema: z.strictObject({
        start_day: day,
        end_day: day,
        totals: z
          .strictObject({
            transactionsCount: z.number().int().min(0),
            totalIncome: dollars,
            totalSpent: dollars,
          })
          .describe('The finance app’s own, never added up from the rows.'),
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
      description:
        "Make the money app's net worth of these days exactly what the finance app's history has. Leave out a day without values. At most 400 days a call. More than three changed days mean a number was copied wrongly: read again and call once more." +
        ' ' +
        PRIVATE,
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

  server.registerTool(
    'ledger_replace_balances',
    {
      title: 'Hand daily account balances to the money app',
      description:
        "Make the money app's daily account balances of these days exactly what the finance app has. Copy each account's date, name, mask, kind and decimal balance as they are without summing or judging; omit missing days. At most 2000 entries a call." +
        ' ' +
        PRIVATE,
      inputSchema: z.strictObject({
        start_day: day,
        end_day: day,
        balances: z.array(balanceEntry).min(1).max(MAX_BALANCE_ENTRIES),
      }),
      annotations: WRITES,
    },
    ({ start_day, end_day, balances }) =>
      ledgerAnswer(async () =>
        response(
          ReplaceAccountBalancesResponseSchema,
          await env.MONEY_FEED.replaceAccountBalances(
            request(ReplaceAccountBalancesRequestSchema, {
              start_day,
              end_day,
              balances: balances.map((entry) => ({
                day: entry.date,
                account: balanceAccountOf(entry.account),
                account_ending: entry.account_mask,
                kind: entry.kind,
                balance_cents: cents(entry.balance),
              })),
            }),
          ),
        ),
      ),
  );

  registerReplaceHoldingsTool(server, env);
}

function registerReplaceHoldingsTool(server: McpServer, env: LedgerToolEnv): void {
  server.registerTool(
    'ledger_replace_holdings',
    {
      title: 'Hand daily security holdings to the money app',
      description:
        "Make the money app's security holdings of these days exactly what the finance app has. For daily current-position snapshots, ALWAYS set start_day = end_day = today and submit ONLY today's snapshot — never backfill historical days and never pass a multi-day range with a single day (which would drop prior days and is refused). Map account_id to account_mask from the accounts list when accounts share a name. If a tickerless 401(k) fund has price 0, pass positive total position value so unit price is derived, or skip unpriced positions (and omit the 401(k) account if most holdings lack prices). Rejects unpriced positive quantities and quantities off by 100x (a Treasury bill counted in dollars of face value): leave out only that holding, never change its quantity, and hand the others over once more. At most 2000 entries a call." +
        ' ' +
        PRIVATE,
      inputSchema: z.strictObject({
        start_day: day,
        end_day: day,
        holdings: z.array(holdingEntry).min(1).max(MAX_HOLDING_ENTRIES),
      }),
      annotations: WRITES,
    },
    ({ start_day, end_day, holdings }) =>
      ledgerAnswer(async () => {
        const mapped = holdings.map((entry) => {
          const priceMicros = effectiveHoldingPriceMicros(entry);
          if (priceMicros === null) throw new Error('unpriced_holding');
          return {
            day: entry.date,
            account: balanceAccountOf(entry.account),
            account_ending: entry.account_mask,
            security: balanceAccountOf(entry.security).toUpperCase(),
            units_micros: decimalToMicros(entry.quantity) ?? '0',
            price_micros: priceMicros,
          };
        });
        return response(
          ReplaceAccountHoldingsResponseSchema,
          await env.MONEY_FEED.replaceAccountHoldings(
            request(ReplaceAccountHoldingsRequestSchema, {
              start_day,
              end_day,
              holdings: mapped,
            }),
          ),
        );
      }),
  );
}

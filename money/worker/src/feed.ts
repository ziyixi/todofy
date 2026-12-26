/**
 * The assistant's four hand-overs (proto/money/feed/v1), each of which replaces a range of days in one transaction or is
 * refused whole, and then nothing changes. ReplaceLedgerDays brings every transaction of the range with the source's own
 * totals: the app adds the rows up itself. ReplaceNetWorthDays brings what everything was worth on some days of it,
 * ReplaceAccountBalances what each account held, and ReplaceAccountHoldings the units and prices behind that. A refusal
 * is remembered as its code and time only, until a hand-over of the same kind is accepted.
 */
import { create, type DescMessage, type MessageShape } from '@ziyixi/proto/protobuf';
import {
  DayRangeSchema,
  ReplaceAccountBalancesRequestSchema,
  ReplaceAccountBalancesResponseSchema,
  ReplaceAccountHoldingsRequestSchema,
  ReplaceAccountHoldingsResponseSchema,
  ReplaceLedgerDaysRequestSchema,
  ReplaceLedgerDaysResponseSchema,
  ReplaceNetWorthDaysRequestSchema,
  ReplaceNetWorthDaysResponseSchema,
  type ReplaceLedgerDaysRequest,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type {
  ErrorCode,
  ReplaceAccountBalancesResponse,
  ReplaceAccountHoldingsResponse,
  ReplaceLedgerDaysResponse,
  ReplaceNetWorthDaysResponse,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { addDays, dayOf, gaps, isDay, type DayRange } from './days.ts';
import {
  balanceKey,
  balanceProblem,
  entryProblem,
  holdingAnomalyProblem,
  holdingKey,
  holdingProblem,
  normalizeBalance,
  normalizeHolding,
  parseMicros,
  totalsProblem,
  validRange,
  withAccount,
} from './ledger.ts';
import {
  ACCOUNT_BALANCES_MAX_DAYS,
  ACCOUNT_HOLDINGS_MAX_DAYS,
  FEED_MAX_DAYS,
  FEED_REACH_MS,
  NET_WORTH_MAX_DAYS,
  TOO_FEW_FLOOR,
} from './limits.ts';
import type { AccountBalanceRow, AccountHoldingRow, HandOver, Store } from './store.ts';

/** What the object answers its entrypoint: a refusal is a value here, and an Error for the caller (service.ts). */
export type FeedAnswer<T> = { readonly ok: T } | { readonly refused: ErrorCode };

function read<Desc extends DescMessage>(schema: Desc, input: unknown): MessageShape<Desc> | null {
  try {
    return fromWire(schema, input as never, { strict: true }).message;
  } catch {
    return null;
  }
}

function refuse(store: Store, kind: HandOver, now: number, code: ErrorCode): { readonly refused: ErrorCode } {
  store.refused(kind, now, code);
  return { refused: code };
}

/** Why the call is refused by its own content, or null. */
function contentProblem(request: ReplaceLedgerDaysRequest, range: DayRange): ErrorCode | null {
  const keys = new Set<string>();
  for (const transaction of request.transactions) {
    const problem = entryProblem(transaction, range);
    if (problem !== null) return problem === 'outside' ? 'day_outside_range' : 'invalid_input';
    if (keys.has(transaction.key)) return 'duplicate_key';
    keys.add(transaction.key);
  }
  return request.totals === undefined ? 'invalid_input' : totalsProblem(request.transactions, request.totals);
}

/** One hand-over of transactions, inside the object's transaction. */
export function replaceLedgerDays(store: Store, input: unknown, now: number): FeedAnswer<ReplaceLedgerDaysResponse> {
  const request = read(ReplaceLedgerDaysRequestSchema, input);
  if (request === null) return refuse(store, 'ledger', now, 'invalid_input');
  const range = { start: request.startDay, end: request.endDay };
  if (!validRange(range, FEED_MAX_DAYS, now)) return refuse(store, 'ledger', now, 'invalid_input');
  const problem = contentProblem(request, range);
  if (problem !== null) return refuse(store, 'ledger', now, problem);
  const held = store.held(range);
  if (held >= TOO_FEW_FLOOR && request.transactions.length * 2 < held) return refuse(store, 'ledger', now, 'too_few');

  store.replaceDays(
    range,
    request.transactions.map((entry) => ({ id: `feed:${entry.key}`, entry: withAccount(entry) })),
    now,
  );
  store.accepted('ledger');
  // A filled gap says nothing about the daily run.
  if (range.end >= dayOf(now - FEED_REACH_MS)) store.setFeedTime(now);
  const missing = gaps(store.given()).findLast((gap) => gap.end < range.start);
  const answer = create(ReplaceLedgerDaysResponseSchema, {
    transactionCount: request.transactions.length,
    ...(missing === undefined
      ? {}
      : { missingRange: create(DayRangeSchema, { startDay: missing.start, endDay: missing.end }) }),
  });
  return { ok: toWire(ReplaceLedgerDaysResponseSchema, answer) };
}

/** One hand-over of net worth, inside the object's transaction. */
export function replaceNetWorthDays(
  store: Store,
  input: unknown,
  now: number,
): FeedAnswer<ReplaceNetWorthDaysResponse> {
  const request = read(ReplaceNetWorthDaysRequestSchema, input);
  if (request === null) return refuse(store, 'net_worth', now, 'invalid_input');
  const range = { start: request.startDay, end: request.endDay };
  const days = request.netWorthDays;
  const valid = days.length > 0 && days.every(({ day, debtsCents }) => isDay(day) && debtsCents >= 0);
  if (!valid || !validRange(range, NET_WORTH_MAX_DAYS, now)) return refuse(store, 'net_worth', now, 'invalid_input');
  if (days.some(({ day }) => day < range.start || day > range.end))
    return refuse(store, 'net_worth', now, 'day_outside_range');
  if (new Set(days.map(({ day }) => day)).size < days.length) return refuse(store, 'net_worth', now, 'duplicate_key');

  const held = new Map(store.netWorth(range).map((row) => [row.day, row]));
  const changed = days.filter(({ day, assetsCents, debtsCents }) => {
    const before = held.get(day);
    return before !== undefined && (before.assets_cents !== assetsCents || before.debts_cents !== debtsCents);
  });
  store.replaceNetWorth(
    range,
    days.map(({ day, assetsCents, debtsCents }) => ({ day, assets_cents: assetsCents, debts_cents: debtsCents })),
  );
  store.accepted('net_worth');
  const answer = create(ReplaceNetWorthDaysResponseSchema, {
    dayCount: days.length,
    changedDayCount: changed.length,
  });
  return { ok: toWire(ReplaceNetWorthDaysResponseSchema, answer) };
}

/** One hand-over of daily account balances, inside the object's transaction. */
export function replaceAccountBalances(
  store: Store,
  input: unknown,
  now: number,
): FeedAnswer<ReplaceAccountBalancesResponse> {
  const request = read(ReplaceAccountBalancesRequestSchema, input);
  if (request === null) return refuse(store, 'balances', now, 'invalid_input');
  const range = { start: request.startDay, end: request.endDay };
  if (request.balances.length === 0 || !validRange(range, ACCOUNT_BALANCES_MAX_DAYS, now))
    return refuse(store, 'balances', now, 'invalid_input');

  const rows: AccountBalanceRow[] = [];
  const keys = new Set<string>();
  for (const raw of request.balances) {
    const normalized = normalizeBalance(raw);
    const problem = balanceProblem(normalized, range);
    if (problem !== null)
      return refuse(store, 'balances', now, problem === 'outside' ? 'day_outside_range' : 'invalid_input');
    const key = balanceKey(normalized.day, normalized.account, normalized.accountEnding, normalized.kind);
    if (keys.has(key)) return refuse(store, 'balances', now, 'duplicate_key');
    keys.add(key);
    rows.push({
      day: normalized.day,
      account: normalized.account,
      account_ending: normalized.accountEnding,
      kind: normalized.kind,
      balance_cents: normalized.balanceCents,
    });
  }

  const held = new Map(
    store.accountBalances(range).map((row) => [balanceKey(row.day, row.account, row.account_ending, row.kind), row]),
  );
  const changed = rows.filter((row) => {
    const before = held.get(balanceKey(row.day, row.account, row.account_ending, row.kind));
    return before !== undefined && before.balance_cents !== row.balance_cents;
  });
  store.replaceAccountBalances(range, rows);
  store.setUpdateTime(now);
  store.accepted('balances');
  const answer = create(ReplaceAccountBalancesResponseSchema, {
    balanceCount: rows.length,
    changedCount: changed.length,
  });
  return { ok: toWire(ReplaceAccountBalancesResponseSchema, answer) };
}

function parseHoldingRows(
  rawHoldings: readonly {
    readonly day: string;
    readonly account: string;
    readonly accountEnding: string;
    readonly security: string;
    readonly unitsMicros: string;
    readonly priceMicros: string;
  }[],
  range: DayRange,
): { readonly ok: AccountHoldingRow[] } | { readonly refused: ErrorCode } {
  const rows: AccountHoldingRow[] = [];
  const keys = new Set<string>();
  for (const raw of rawHoldings) {
    const unitsMicros = parseMicros(raw.unitsMicros);
    const priceMicros = parseMicros(raw.priceMicros);
    if (unitsMicros === null || priceMicros === null) return { refused: 'invalid_input' };
    const normalized = normalizeHolding({
      day: raw.day,
      account: raw.account,
      accountEnding: raw.accountEnding,
      security: raw.security,
      unitsMicros,
      priceMicros,
    });
    const problem = holdingProblem(normalized, range);
    if (problem !== null) {
      const code: ErrorCode =
        problem === 'outside' ? 'day_outside_range' : problem === 'unpriced' ? 'unpriced_holding' : 'invalid_input';
      return { refused: code };
    }
    const key = holdingKey(normalized.day, normalized.account, normalized.accountEnding, normalized.security);
    if (keys.has(key)) return { refused: 'duplicate_key' };
    keys.add(key);
    rows.push({
      day: normalized.day,
      account: normalized.account,
      account_ending: normalized.accountEnding,
      security: normalized.security,
      units_micros: normalized.unitsMicros,
      price_micros: normalized.priceMicros,
    });
  }
  return { ok: rows };
}

function hasAmbiguousAccount(store: Store, rows: readonly AccountHoldingRow[]): boolean {
  const endingsByAccount = store.accountEndingsByAccount();
  for (const row of rows) {
    const endings = endingsByAccount.get(row.account) ?? new Set<string>();
    endings.add(row.account_ending);
    endingsByAccount.set(row.account, endings);
  }
  return rows.some((row) => {
    if (row.account_ending !== '') return false;
    const endings = endingsByAccount.get(row.account);
    return endings !== undefined && (endings.size >= 2 || [...endings].some((ending) => ending !== ''));
  });
}

function wouldDropHoldingDays(
  range: DayRange,
  rows: readonly AccountHoldingRow[],
  existingRows: readonly AccountHoldingRow[],
): boolean {
  if (range.start >= range.end) return false;
  const submittedDays = new Set(rows.map((row) => row.day));
  if (submittedDays.size <= 1) return true;
  const existingDays = new Set(existingRows.map((row) => row.day));
  return [...existingDays].some((day) => !submittedDays.has(day));
}

/** One hand-over of daily account holdings, inside the object's transaction. */
export function replaceAccountHoldings(
  store: Store,
  input: unknown,
  now: number,
): FeedAnswer<ReplaceAccountHoldingsResponse> {
  const request = read(ReplaceAccountHoldingsRequestSchema, input);
  if (request === null) return refuse(store, 'holdings', now, 'invalid_input');
  const range = { start: request.startDay, end: request.endDay };
  if (request.holdings.length === 0 || !validRange(range, ACCOUNT_HOLDINGS_MAX_DAYS, now))
    return refuse(store, 'holdings', now, 'invalid_input');

  const parsed = parseHoldingRows(request.holdings, range);
  if ('refused' in parsed) return refuse(store, 'holdings', now, parsed.refused);
  const rows = parsed.ok;

  if (hasAmbiguousAccount(store, rows)) return refuse(store, 'holdings', now, 'ambiguous_account');

  const existingRows = store.accountHoldings(range);
  if (wouldDropHoldingDays(range, rows, existingRows)) return refuse(store, 'holdings', now, 'range_would_drop_days');

  const positiveBalances = new Map<string, number>();
  for (const bal of store.accountBalances(range)) {
    if (bal.balance_cents <= 0) continue;
    const key = `${bal.day}\0${bal.account}\0${bal.account_ending}`;
    positiveBalances.set(key, (positiveBalances.get(key) ?? 0) + bal.balance_cents);
  }
  const prior = new Map<string, AccountHoldingRow>();
  for (const prev of store.recentHoldingsBefore(addDays(range.start, -14), range.start)) {
    prior.set(`${prev.account}\0${prev.account_ending}\0${prev.security}`, prev);
  }
  if (holdingAnomalyProblem(rows, positiveBalances, prior) !== null)
    return refuse(store, 'holdings', now, 'unit_count_anomaly');

  const held = new Map(
    existingRows.map((row) => [holdingKey(row.day, row.account, row.account_ending, row.security), row]),
  );
  const changed = rows.filter((row) => {
    const before = held.get(holdingKey(row.day, row.account, row.account_ending, row.security));
    return (
      before !== undefined && (before.units_micros !== row.units_micros || before.price_micros !== row.price_micros)
    );
  });
  store.replaceAccountHoldings(range, rows);
  store.setUpdateTime(now);
  store.accepted('holdings');
  const answer = create(ReplaceAccountHoldingsResponseSchema, {
    holdingCount: rows.length,
    changedCount: changed.length,
  });
  return { ok: toWire(ReplaceAccountHoldingsResponseSchema, answer) };
}

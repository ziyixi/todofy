/**
 * The assistant's two hand-overs (proto/money/feed/v1), each of which replaces a range of days in one transaction or is
 * refused whole, and then nothing changes. ReplaceLedgerDays brings every transaction of the range with the source's own
 * totals: the app adds the rows up itself. ReplaceNetWorthDays brings what everything was worth on some days of it. A
 * refusal is remembered as its code and time only, until a hand-over of the same kind is accepted.
 */
import { create, type DescMessage, type MessageShape } from '@ziyixi/proto/protobuf';
import {
  DayRangeSchema,
  ReplaceLedgerDaysRequestSchema,
  ReplaceLedgerDaysResponseSchema,
  ReplaceNetWorthDaysRequestSchema,
  ReplaceNetWorthDaysResponseSchema,
  type ReplaceLedgerDaysRequest,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type {
  ErrorCode,
  ReplaceLedgerDaysResponse,
  ReplaceNetWorthDaysResponse,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { dayOf, gaps, isDay, type DayRange } from './days.ts';
import { entryProblem, totalsProblem, validRange, withAccount } from './ledger.ts';
import { FEED_MAX_DAYS, FEED_REACH_MS, NET_WORTH_MAX_DAYS, TOO_FEW_FLOOR } from './limits.ts';
import type { HandOver, Store } from './store.ts';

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

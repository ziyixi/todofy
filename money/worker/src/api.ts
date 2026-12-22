/**
 * The owner API (proto/money/ui/v1) and the shared backup methods (proto/common/backup/v1): one handler per rpc of
 * MoneyUiService and BackupService, inside MoneyState (state.ts), after the Worker's checks (index.ts).
 */
import { RESTORE_REFUSALS } from '@ziyixi/backup-kit';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { ErrorCode, type LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { LedgerSchema, TransactionSchema, type Ledger, type Transaction } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import {
  QueryNetWorthResponseSchema,
  SearchTransactionsResponseSchema,
  type ImportLedgerRequest,
  type MoneyUiService,
} from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { cursorOf } from '@ziyixi/worker-kit/status';
import type { LedgerBackup } from './backup.ts';
import { dayCount, gaps, isDay, type DayRange } from './days.ts';
import { entryProblem, feedStale, validRange, withAccount } from './ledger.ts';
import { IMPORT_MAX_DAYS, IMPORT_MAX_ROWS, MISSING_RANGES_MAX, NET_WORTH_MAX_DAYS, SEARCH_PAGE_MAX } from './limits.ts';
import { moneyError } from './reasons.ts';
import type { Store, TransactionRow } from './store.ts';

/** What MoneyState gives every handler. */
export interface ApiState {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly backup: LedgerBackup;
  /** Sets the Alarm for a restore that started. */
  readonly restoreStarted: () => Promise<void>;
}

function bad(message: string): never {
  throw moneyError('BAD_REQUEST', message);
}

type Call = OwnerCall<ApiState>;

function ledgerMessage({ env: { store }, now }: Call): Ledger {
  const given = store.given();
  const feedTime = store.feedTime();
  const refusal = store.refusal();
  return create(LedgerSchema, {
    name: 'ledger',
    startDay: given[0]?.start ?? '',
    endDay: given.at(-1)?.end ?? '',
    transactionCount: store.total(),
    ...(feedTime === null ? {} : { feedTime: timestampFromMs(feedTime) }),
    ...(refusal === null
      ? {}
      : {
          refusal: {
            refuseTime: timestampFromMs(refusal.at),
            code: ErrorCode[refusal.code.toUpperCase() as keyof typeof ErrorCode],
          },
        }),
    stale: feedStale(feedTime, now),
    missingRanges: gaps(given)
      .slice(-MISSING_RANGES_MAX)
      .map((gap) => ({ startDay: gap.start, endDay: gap.end })),
  });
}

function transactionMessage(row: TransactionRow): Transaction {
  return create(TransactionSchema, {
    day: row.day,
    merchant: row.merchant,
    amountCents: row.amount_cents,
    kind: row.kind as Kind,
    category: row.category,
    parentCategory: row.parent_category,
    account: row.account,
    accountEnding: row.account_ending,
    pending: row.pending === 1,
    excluded: row.excluded === 1,
  });
}

/** The days a read asks for. */
function readRange(request: { readonly startDay: string; readonly endDay: string }): DayRange {
  const range = { start: request.startDay, end: request.endDay };
  if (!isDay(range.start) || !isDay(range.end) || range.start > range.end) bad('the days are not a range');
  return range;
}

/** Checks an import; the days it replaces. */
function importRange(request: ImportLedgerRequest, now: number): DayRange {
  const range = { start: request.startDay, end: request.endDay };
  if (!validRange(range, IMPORT_MAX_DAYS, now)) bad('the days are not a range of at most 367 days up to today');
  if (request.transactions.length > IMPORT_MAX_ROWS) throw moneyError('TOO_MANY_TRANSACTIONS');
  for (const entry of request.transactions) {
    const problem = entryProblem(entry, range);
    if (problem === 'outside') throw moneyError('DAY_OUTSIDE_RANGE');
    if (problem === 'invalid') bad('a transaction breaks its rules');
  }
  return range;
}

function ledgerName(name: string): void {
  if (name !== 'ledger') throw moneyError('NOT_FOUND');
}

export const handlers: ServiceHandlers<ShapeOf<typeof MoneyUiService>, Call> = {
  getLedger(request, call) {
    ledgerName(request.name);
    return Promise.resolve(ledgerMessage(call));
  },

  searchTransactions(request, call) {
    const range = readRange(request);
    if (request.pageSize < 0) bad('page_size is negative');
    const size = request.pageSize === 0 ? SEARCH_PAGE_MAX : Math.min(request.pageSize, SEARCH_PAGE_MAX);
    const parameters = { ...range };
    const after = cursorOf(bad, request.pageToken, parameters, (cursor) =>
      Array.isArray(cursor) && cursor.length === 2 && typeof cursor[0] === 'string' && typeof cursor[1] === 'string'
        ? ([cursor[0], cursor[1]] as const)
        : null,
    );
    const rows = call.env.store.page(range, after, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return Promise.resolve(
      create(SearchTransactionsResponseSchema, {
        transactions: page.map(transactionMessage),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken([last.day, last.id], parameters) : '',
      }),
    );
  },

  queryNetWorth(request, call) {
    ledgerName(request.name);
    const range = readRange(request);
    if (dayCount(range) > NET_WORTH_MAX_DAYS) bad('the range is longer than 3661 days');
    return Promise.resolve(
      create(QueryNetWorthResponseSchema, {
        netWorthDays: call.env.store
          .netWorth(range)
          .map((row) => ({ day: row.day, assetsCents: row.assets_cents, debtsCents: row.debts_cents })),
      }),
    );
  },

  importLedger(request, call) {
    ledgerName(request.name);
    const range = importRange(request, call.now);
    const resource = `${range.start}/${range.end}`;
    const answer = call.env.transact(() => {
      if (request.requestId !== '') {
        const logged = call.env.store.request(request.requestId, call.now);
        if (logged !== undefined) {
          if (logged.rpc !== 'importLedger' || logged.resource !== resource)
            bad('the request_id was used for another request');
          return fromWire(LedgerSchema, JSON.parse(logged.response) as never).message;
        }
      }
      // An export file has no identifiers: a row's place in the call names it within its day.
      call.env.store.replaceDays(
        range,
        request.transactions.map((entry, index) => ({
          id: `import:${entry.day}:${String(index)}`,
          entry: withAccount(entry),
        })),
      );
      call.env.store.pruneRequests(call.now);
      const ledger = ledgerMessage(call);
      if (request.requestId !== '')
        call.env.store.putRequest(
          request.requestId,
          'importLedger',
          resource,
          JSON.stringify(toWire(LedgerSchema, ledger)),
          call.now,
        );
      return ledger;
    });
    return Promise.resolve(answer);
  },
};

function backupMessage({ env, now }: Call) {
  return fromWire(BackupStatusSchema, env.backup.status(now)).message;
}

function backupName(name: string): void {
  if (name !== 'backupStatus') throw moneyError('NOT_FOUND');
}

export const backupHandlers: ServiceHandlers<ShapeOf<typeof BackupService>, Call> = {
  getBackupStatus(request, call) {
    backupName(request.name);
    return Promise.resolve(backupMessage(call));
  },

  async restoreBackup(request, call) {
    backupName(request.name);
    const started = await call.env.backup.start(request.backup, call.now);
    if (!started.ok) throw moneyError(RESTORE_REFUSALS[started.code].reason);
    await call.env.restoreStarted();
    return backupMessage(call);
  },
};

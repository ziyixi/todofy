/**
 * The owner API (proto/money/ui/v1) and the shared backup methods (proto/common/backup/v1): one handler per rpc of
 * MoneyUiService and BackupService, inside MoneyState (state.ts), after the Worker's checks (index.ts).
 */
import type { StoreHost } from '@ziyixi/backup-kit/store';
import { storeBackupHandlers } from '@ziyixi/backup-kit/store-api';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import {
  ErrorCode,
  type AccountKind,
  type LedgerTransaction_Kind as Kind,
} from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { LedgerSchema, TransactionSchema, type Ledger, type Transaction } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import {
  CommitBalanceImportResponseSchema,
  PreviewBalanceImportResponseSchema,
  QueryAccountBalancesResponseSchema,
  QueryAccountHoldingsResponseSchema,
  QueryNetWorthResponseSchema,
  SearchTransactionsResponseSchema,
  StageBalanceImportResponseSchema,
  type ImportLedgerRequest,
  type MoneyUiService,
  type StageBalanceImportRequest,
} from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { cursorOf } from '@ziyixi/worker-kit/status';
import { dayCount, gaps, isDay, type DayRange } from './days.ts';
import {
  balanceKey,
  balanceProblem,
  entryProblem,
  feedStale,
  normalizeBalance,
  validRange,
  withAccount,
} from './ledger.ts';
import {
  ACCOUNT_BALANCES_MAX_DAYS,
  ACCOUNT_HOLDINGS_MAX_DAYS,
  BALANCE_IMPORT_CHUNK_MAX,
  BALANCE_IMPORT_MAX_ROWS,
  BALANCE_IMPORT_MAX_SESSIONS,
  BALANCE_IMPORT_TTL_MS,
  BALANCE_PAGE_MAX,
  HOLDING_PAGE_MAX,
  IMPORT_MAX_DAYS,
  IMPORT_MAX_ROWS,
  MISSING_RANGES_MAX,
  NET_WORTH_MAX_DAYS,
  SEARCH_PAGE_MAX,
} from './limits.ts';
import { moneyError } from './reasons.ts';
import type { StaleAccountSummary } from './stale-accounts.ts';
import type { AccountBalanceRow, Store, TransactionRow } from './store.ts';

/** What MoneyState gives every handler. */
export interface ApiState {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly backup: StoreHost;
  /** Sets the Alarm for a restore that started. */
  readonly arm: () => Promise<void>;
  /** Currently stale active accounts (cached on MoneyState). */
  readonly staleAccounts: () => readonly StaleAccountSummary[];
  /** Invalidates cached balance summaries after a commit modifies account_balances. */
  readonly onBalancesChanged: () => void;
}

function bad(message: string): never {
  throw moneyError('BAD_REQUEST', message);
}

type Call = OwnerCall<ApiState>;

function ledgerMessage({ env: { store, staleAccounts }, now }: Call): Ledger {
  const given = store.given();
  const feedTime = store.feedTime();
  const updateTime = store.updateTime();
  const refusal = store.refusal();
  return create(LedgerSchema, {
    name: 'ledger',
    startDay: given[0]?.start ?? '',
    endDay: given.at(-1)?.end ?? '',
    transactionCount: store.total(),
    ...(feedTime === null ? {} : { feedTime: timestampFromMs(feedTime) }),
    ...(updateTime === null ? {} : { updateTime: timestampFromMs(updateTime) }),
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
    staleAccounts: staleAccounts().map((item) => ({
      account: item.account,
      accountEnding: item.accountEnding,
      kind: item.kind,
      unchangedDays: item.unchangedDays,
      lastChangedDay: item.lastChangedDay,
    })),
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

/** Validates and normalizes one balance-import chunk, throwing with exact 1-based row index metadata on any problem. */
function validatedBalanceChunk(
  request: StageBalanceImportRequest,
  now: number,
): {
  readonly range: DayRange;
  readonly rows: AccountBalanceRow[];
} {
  const range = { start: request.startDay, end: request.endDay };
  if (!validRange(range, ACCOUNT_BALANCES_MAX_DAYS, now))
    bad('the days are not a range of at most 3661 days up to tomorrow');
  if (request.rowOffset < 0) bad('row_offset is negative');
  if (request.balances.length === 0 || request.balances.length > BALANCE_IMPORT_CHUNK_MAX)
    bad(`a chunk must hold between 1 and ${String(BALANCE_IMPORT_CHUNK_MAX)} balances`);
  const rows: AccountBalanceRow[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < request.balances.length; index++) {
    const raw = request.balances[index];
    if (raw === undefined) continue;
    const rowNumber = String(request.rowOffset + index + 1);
    const normalized = normalizeBalance(raw);
    const problem = balanceProblem(normalized, range);
    if (problem !== null) {
      throw moneyError('INVALID_BALANCE_ROW', undefined, {
        row: rowNumber,
        problem: problem === 'outside' ? 'day_outside_range' : 'invalid_fields',
      });
    }
    const key = balanceKey(normalized.day, normalized.account, normalized.accountEnding, normalized.kind);
    if (seen.has(key)) throw moneyError('DUPLICATE_BALANCE_KEY', undefined, { row: rowNumber });
    seen.add(key);
    rows.push({
      day: normalized.day,
      account: normalized.account,
      account_ending: normalized.accountEnding,
      kind: normalized.kind,
      balance_cents: normalized.balanceCents,
    });
  }
  return { range, rows };
}

function balanceCursor(pageToken: string, range: DayRange): readonly [string, string, string, number] | null {
  return cursorOf(bad, pageToken, { ...range }, (cursor) =>
    Array.isArray(cursor) &&
    cursor.length === 4 &&
    typeof cursor[0] === 'string' &&
    typeof cursor[1] === 'string' &&
    typeof cursor[2] === 'string' &&
    typeof cursor[3] === 'number' &&
    Number.isInteger(cursor[3])
      ? ([cursor[0], cursor[1], cursor[2], cursor[3]] as const)
      : null,
  );
}

function holdingCursor(pageToken: string, range: DayRange): readonly [string, string, string, string] | null {
  return cursorOf(bad, pageToken, { ...range }, (cursor) =>
    Array.isArray(cursor) &&
    cursor.length === 4 &&
    typeof cursor[0] === 'string' &&
    typeof cursor[1] === 'string' &&
    typeof cursor[2] === 'string' &&
    typeof cursor[3] === 'string'
      ? ([cursor[0], cursor[1], cursor[2], cursor[3]] as const)
      : null,
  );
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

  queryAccountBalances(request, call) {
    ledgerName(request.name);
    const range = readRange(request);
    if (dayCount(range) > ACCOUNT_BALANCES_MAX_DAYS) bad('the range is longer than 3661 days');
    if (request.pageSize < 0) bad('page_size is negative');
    const size = request.pageSize === 0 ? BALANCE_PAGE_MAX : Math.min(request.pageSize, BALANCE_PAGE_MAX);
    const after = balanceCursor(request.pageToken, range);
    const rows = call.env.store.balancePage(range, after, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return Promise.resolve(
      create(QueryAccountBalancesResponseSchema, {
        balances: page.map((row) => ({
          day: row.day,
          account: row.account,
          accountEnding: row.account_ending,
          kind: row.kind as AccountKind,
          balanceCents: row.balance_cents,
        })),
        nextPageToken:
          rows.length > size && last !== undefined
            ? encodePageToken([last.day, last.account, last.account_ending, last.kind], { ...range })
            : '',
      }),
    );
  },

  queryAccountHoldings(request, call) {
    ledgerName(request.name);
    const range = readRange(request);
    if (dayCount(range) > ACCOUNT_HOLDINGS_MAX_DAYS) bad('the range is longer than 3661 days');
    if (request.pageSize < 0) bad('page_size is negative');
    const size = request.pageSize === 0 ? HOLDING_PAGE_MAX : Math.min(request.pageSize, HOLDING_PAGE_MAX);
    const after = holdingCursor(request.pageToken, range);
    const rows = call.env.store.holdingPage(range, after, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return Promise.resolve(
      create(QueryAccountHoldingsResponseSchema, {
        holdings: page.map((row) => ({
          day: row.day,
          account: row.account,
          accountEnding: row.account_ending,
          security: row.security,
          unitsMicros: String(row.units_micros),
          priceMicros: String(row.price_micros),
        })),
        nextPageToken:
          rows.length > size && last !== undefined
            ? encodePageToken([last.day, last.account, last.account_ending, last.security], { ...range })
            : '',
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
        call.now,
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

  stageBalanceImport(request, call) {
    ledgerName(request.name);
    const { range, rows } = validatedBalanceChunk(request, call.now);
    const resource = `${request.sessionId}:${String(request.rowOffset)}`;
    const answer = call.env.transact(() => {
      if (request.requestId !== '') {
        const logged = call.env.store.request(request.requestId, call.now);
        if (logged !== undefined) {
          if (logged.rpc !== 'stageBalanceImport' || logged.resource !== resource)
            bad('the request_id was used for another request');
          return fromWire(StageBalanceImportResponseSchema, JSON.parse(logged.response) as never).message;
        }
      }
      call.env.store.pruneBalanceImportSessions(call.now);
      const existing = call.env.store.balanceImportSession(request.sessionId);
      if (existing === null) {
        if (request.rowOffset !== 0) bad('the first staged chunk must start at row_offset 0');
        call.env.store.trimBalanceImportSessions(BALANCE_IMPORT_MAX_SESSIONS - 1);
      } else {
        if (existing.start_day !== range.start || existing.end_day !== range.end)
          bad('the staging session date range does not match');
        if (existing.row_count !== request.rowOffset) bad('chunk row_offset does not match staged row count');
      }
      const nextCount = (existing?.row_count ?? 0) + rows.length;
      if (nextCount > BALANCE_IMPORT_MAX_ROWS) throw moneyError('TOO_MANY_BALANCES');
      const staged = call.env.store.stageBalanceImportChunk(
        request.sessionId,
        range,
        rows,
        request.rowOffset,
        call.now,
      );
      if (!staged.ok) throw moneyError('DUPLICATE_BALANCE_KEY', undefined, { row: String(staged.duplicateRow) });
      call.env.store.pruneRequests(call.now);
      const response = create(StageBalanceImportResponseSchema, {
        sessionId: request.sessionId,
        stagedRowCount: staged.total,
      });
      if (request.requestId !== '') {
        call.env.store.putRequest(
          request.requestId,
          'stageBalanceImport',
          resource,
          JSON.stringify(toWire(StageBalanceImportResponseSchema, response)),
          call.now,
        );
      }
      return response;
    });
    return Promise.resolve(answer);
  },

  previewBalanceImport(request, call) {
    ledgerName(request.name);
    const session = call.env.store.balanceImportSession(request.sessionId);
    if (session === null || session.updated_at <= call.now - BALANCE_IMPORT_TTL_MS) {
      throw moneyError('IMPORT_SESSION_NOT_FOUND');
    }
    const range = { start: session.start_day, end: session.end_day };
    const diff = call.env.store.balanceImportDiff(session.session_id, range);
    const accounts = call.env.store.balanceImportAccounts(session.session_id);
    return Promise.resolve(
      create(PreviewBalanceImportResponseSchema, {
        etag: call.env.store.balancesEtag(),
        sessionId: session.session_id,
        startDay: session.start_day,
        endDay: session.end_day,
        rowCount: session.row_count,
        accountCount: accounts.length,
        addedCount: diff.added,
        changedCount: diff.changed,
        deletedCount: diff.deleted,
        accounts: accounts.map((row) => ({
          account: row.account,
          accountEnding: row.account_ending,
          kind: row.kind as AccountKind,
          firstDay: row.first_day,
          lastDay: row.last_day,
          rowCount: row.row_count,
        })),
      }),
    );
  },

  commitBalanceImport(request, call) {
    ledgerName(request.name);
    if (request.expectedRowCount <= 0) bad('expected_row_count must be positive');
    const answer = call.env.transact(() => {
      if (request.requestId !== '') {
        const logged = call.env.store.request(request.requestId, call.now);
        if (logged !== undefined) {
          if (logged.rpc !== 'commitBalanceImport' || logged.resource !== request.sessionId)
            bad('the request_id was used for another request');
          return fromWire(CommitBalanceImportResponseSchema, JSON.parse(logged.response) as never).message;
        }
      }
      call.env.store.pruneBalanceImportSessions(call.now);
      const session = call.env.store.balanceImportSession(request.sessionId);
      if (session === null) throw moneyError('IMPORT_SESSION_NOT_FOUND');
      const stagedCount = call.env.store.balanceImportStagedCount(session.session_id);
      if (session.row_count !== request.expectedRowCount || stagedCount !== request.expectedRowCount) {
        bad('staged row count does not match expected_row_count');
      }
      if (request.etag !== call.env.store.balancesEtag()) throw moneyError('BALANCE_IMPORT_STALE');
      const range = { start: session.start_day, end: session.end_day };
      const diff = call.env.store.balanceImportDiff(session.session_id, range);
      call.env.store.commitBalanceImport(session.session_id, range);
      call.env.store.setUpdateTime(call.now);
      call.env.onBalancesChanged();
      call.env.store.pruneRequests(call.now);
      const response = create(CommitBalanceImportResponseSchema, {
        startDay: session.start_day,
        endDay: session.end_day,
        rowCount: stagedCount,
        addedCount: diff.added,
        changedCount: diff.changed,
        deletedCount: diff.deleted,
      });
      if (request.requestId !== '') {
        call.env.store.putRequest(
          request.requestId,
          'commitBalanceImport',
          request.sessionId,
          JSON.stringify(toWire(CommitBalanceImportResponseSchema, response)),
          call.now,
        );
      }
      return response;
    });
    return Promise.resolve(answer);
  },
};

export const backupHandlers = storeBackupHandlers(moneyError);

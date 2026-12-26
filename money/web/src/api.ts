/** The owner API (proto/money/ui/v1) on this origin: Access cookies, JSON mutations with the CSRF header. */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type {
  AccountBalanceDay,
  AccountHoldingDay,
  Ledger,
  NetWorthDay,
  Transaction,
} from '@ziyixi/proto/money/ui/v1/ledger_pb';
import {
  MoneyUiService,
  type CommitBalanceImportResponse,
  type PreviewBalanceImportResponse,
  type StageBalanceImportResponse,
} from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { listAll, newRequestId, sameOriginSend, withApiErrors, withRetry } from '@ziyixi/owner-client';
import type { BalanceChunk } from './model/balance-import.ts';
import type { Part } from './model/export-file.ts';
import type { DayRange } from './model/months.ts';

export { ApiError, errorMessage } from '@ziyixi/owner-client';

/** The page opens from the device, so a login that ran out is found and renewed here; no amount is ever kept there. */
const send = askingAlways(sameOriginSend());
const api = withApiErrors(createHttpClient(MoneyUiService, send), {
  detail: (status) => (Object.keys(status.metadata).length > 0 ? status.metadata : undefined),
});
const backupApi = withApiErrors(createHttpClient(BackupService, send));

const LEDGER = 'ledger';

export function getLedger(): Promise<Ledger> {
  return api.getLedger({ name: LEDGER });
}

/** Every transaction of the days, oldest first. */
export function transactions({ start, end }: DayRange): Promise<Transaction[]> {
  return listAll(async (pageToken) => {
    const answer = await api.searchTransactions({ startDay: start, endDay: end, pageToken });
    return { items: answer.transactions, next: answer.nextPageToken };
  });
}

export async function netWorth({ start, end }: DayRange): Promise<NetWorthDay[]> {
  return (await api.queryNetWorth({ name: LEDGER, startDay: start, endDay: end })).netWorthDays;
}

/** Every daily account balance of the days, oldest first, paginated across all pages. */
export function accountBalances({ start, end }: DayRange): Promise<AccountBalanceDay[]> {
  return listAll(async (pageToken) => {
    const answer = await api.queryAccountBalances({ name: LEDGER, startDay: start, endDay: end, pageToken });
    return { items: answer.balances, next: answer.nextPageToken };
  });
}

/** Every daily security holding of the days, oldest first, paginated across all pages. */
export function accountHoldings({ start, end }: DayRange): Promise<AccountHoldingDay[]> {
  return listAll(async (pageToken) => {
    const answer = await api.queryAccountHoldings({ name: LEDGER, startDay: start, endDay: end, pageToken });
    return { items: answer.holdings, next: answer.nextPageToken };
  });
}

export function backupStatus(): Promise<BackupStatus> {
  return backupApi.getBackupStatus({ name: 'backupStatus' });
}

/** Makes the part's days exactly its transactions; a transient failure is repeated once with the same request ID. */
export function importPart({ start, end, entries }: Part): Promise<Ledger> {
  const requestId = newRequestId();
  return withRetry(() =>
    api.importLedger({ name: LEDGER, startDay: start, endDay: end, transactions: [...entries], requestId }),
  );
}

/** Uploads one validated chunk of daily account balances into a temporary staging session without touching live rows. */
export function stageBalanceChunk(
  sessionId: string,
  { start, end }: DayRange,
  chunk: BalanceChunk,
): Promise<StageBalanceImportResponse> {
  const requestId = newRequestId();
  return withRetry(() =>
    api.stageBalanceImport({
      name: LEDGER,
      sessionId,
      startDay: start,
      endDay: end,
      rowOffset: chunk.rowOffset,
      balances: [...chunk.entries],
      requestId,
    }),
  );
}

/** Reads the server-computed summary and diff against live account_balances before confirmation. */
export function previewBalanceImport(sessionId: string): Promise<PreviewBalanceImportResponse> {
  return api.previewBalanceImport({ name: LEDGER, sessionId });
}

/** Atomically commits a staged balance import session into live account_balances in one SQLite transaction. */
export function commitBalanceImport({
  sessionId,
  rowCount,
  etag,
}: PreviewBalanceImportResponse): Promise<CommitBalanceImportResponse> {
  const requestId = newRequestId();
  return withRetry(() =>
    api.commitBalanceImport({ name: LEDGER, sessionId, expectedRowCount: rowCount, etag, requestId }),
  );
}

/** The owner API (proto/money/ui/v1) on this origin: Access cookies, JSON mutations with the CSRF header. */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { AccountBalanceDay, Ledger, NetWorthDay, Transaction } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { listAll, newRequestId, sameOriginSend, withApiErrors, withRetry } from '@ziyixi/owner-client';
import type { Part } from './model/export-file.ts';
import type { DayRange } from './model/months.ts';

export { ApiError, errorMessage } from '@ziyixi/owner-client';

/** The page opens from the device, so a login that ran out is found and renewed here; no amount is ever kept there. */
const send = askingAlways(sameOriginSend());
const api = withApiErrors(createHttpClient(MoneyUiService, send));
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

export async function accountBalances({ start, end }: DayRange): Promise<AccountBalanceDay[]> {
  return (await api.queryAccountBalances({ name: LEDGER, startDay: start, endDay: end })).balances;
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

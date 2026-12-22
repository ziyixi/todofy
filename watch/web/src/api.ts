/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1.
 * Each action keeps its request_id; authorization failures are returned without automatic replay.
 */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { readDetail, type Status } from '@ziyixi/proto/rpc-status';
import type { ErrorReason } from '@ziyixi/proto/watch/ui/v1/errors_pb';
import { WatchSchema, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { ApiError, sameOriginSend, withApiErrors, type ErrorCopy } from '@ziyixi/owner-client';

export { ApiError, errorMessage, newRequestId, withRetry } from '@ziyixi/owner-client';

/**
 * An ErrorInfo reason the API answers: watch.ui.v1's own (errors.proto), one every API shares (CommonReason) or
 * BackupService's (common.backup.v1).
 */
export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof CommonReason | keyof typeof BackupReason,
  'UNSPECIFIED'
>;

/** The UI's own copy for the reasons it explains differently; the rest show the server's LocalizedMessage. */
const COPY: ErrorCopy<Watch> = {
  messages: {
    ETAG_MISMATCH: '这个监视已在别处修改，已载入最新内容',
    CSRF_FAILED: '请求来源或格式无效，请刷新页面后重试',
  } satisfies Partial<Record<Reason, string>>,
  /** The watch an ETAG_MISMATCH or WATCH_EXISTS carries. */
  detail: (status: Status) => readDetail(status, WatchSchema),
};

/** The watch a failure carries (an ETAG_MISMATCH's or WATCH_EXISTS's current watch), or null. */
export function conflictWatch(error: unknown): Watch | null {
  return error instanceof ApiError ? (error as ApiError<Watch>).detail : null;
}

/** The page opens from the device, so a login that ran out is found and renewed here; no answer is ever kept there. */
const send = askingAlways(sameOriginSend());

/** WatchUiService: `api.getWatch({ name: 'watches/kettle' })` resolves to a Watch. */
export const api = withApiErrors(createHttpClient(WatchUiService, send), COPY);

/** The app's own backup, common.backup.v1's BackupService: `backupApi.restoreBackup({ name: 'backupStatus', backup })`. */
export const backupApi = withApiErrors(createHttpClient(BackupService, send), COPY);

/** Every watch, page by page (at most WATCHES_MAX in all). */
export async function listAllWatches(filter = ''): Promise<Watch[]> {
  const watches: Watch[] = [];
  let pageToken = '';
  do {
    const page = await api.listWatches({ pageSize: 50, pageToken, filter });
    watches.push(...page.watches);
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  return watches;
}

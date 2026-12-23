/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1. */
import { ApiError, sameOriginSend, withApiErrors, type ErrorCopy } from '@ziyixi/owner-client';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';

export { ApiError, errorMessage } from '@ziyixi/owner-client';

/** The page's own copy for the reasons it can say more plainly; the rest show the server's message. */
const COPY: ErrorCopy = {
  messages: {
    BAD_REQUEST: '有一处改动云端读不懂。',
    COUNTS_FULL: '这份谱在太多设备上练过，这台设备练的时间只留在这里。',
    CSRF_FAILED: '页面已过期，刷新后再试。',
    FILE_TOO_LARGE: '这份谱是空的，或者超过了 400 张图片或 256 MB。',
    INTERNAL: '云端内部出错，稍后会再试。',
    NOTES_FULL: '这份谱上的批注已经到了上限，新写的只留在这台设备上。',
    PARTS_MISSING: '文件没有传完整，会接着传。',
    RESTORE_RUNNING: '云端正在从备份恢复，完成后会接着同步。',
    SHELF_FULL: '云端放满了 1000 份谱。删掉的谱要等 30 天才腾出位置。',
    UNAUTHORIZED: '登录已过期。',
    UNAVAILABLE: '云端暂时不可用，稍后会再试。',
  },
};

export const api = withApiErrors(createHttpClient(PianoUiService, sameOriginSend()), COPY);
export type Api = typeof api;
export const backups = withApiErrors(createHttpClient(BackupService, sameOriginSend()), COPY);

/** Whether a call may do better later: no network, or a service that cannot answer now. */
export const passing = (error: unknown): boolean =>
  error instanceof ApiError && (error.transient || error.status === 429 || error.reason === 'RESTORE_RUNNING');

/** Whether the service itself said that the login is over. */
export const loginOver = (error: unknown): boolean => error instanceof ApiError && error.status === 401;

/**
 * Whether the Access session is over. A page cannot tell that from a missing network by a failed call: both only fail.
 * A request that does not follow the way to the sign-in page can.
 */
export async function signedOut(): Promise<boolean> {
  try {
    const { type, status } = await fetch('/api/v1/shelf', {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
    });
    return type === 'opaqueredirect' || status === 401 || status === 403;
  } catch {
    return false;
  }
}

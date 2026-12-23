/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1. */
import { ApiError, sameOriginSend, withApiErrors, type ErrorCopy } from '@ziyixi/owner-client';
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { network } from './network.ts';

export { ApiError, errorMessage } from '@ziyixi/owner-client';

/** The page's own copy for the reasons it can say more plainly; the rest show the server's message. */
const COPY: ErrorCopy = {
  messages: {
    ADDRESS_REFUSED: '这个网址取不了，要一个能公开打开的网址。',
    BAD_REQUEST: '输入不对，检查后再试一次。',
    CSRF_FAILED: '页面已过期，刷新后再试。',
    FILE_TOO_LARGE: '这个文件是空的，或者超过了 512 MB。',
    INTERNAL: '服务内部出错，稍后再试。',
    NOT_FOUND: '找不到这本书，可能已经彻底删掉了。',
    PARTS_MISSING: '文件没有传完整，再传一次会接着传。',
    RESTORE_RUNNING: '正在从备份恢复，完成后再刷新。',
    SHELF_CHANGED: '书架刚在另一台设备上变过，已经换成新的样子。',
    SHELF_FULL: '书架满了，先删掉几本。',
    TOO_MANY_MARKS: '这本书的划线已经到了上限。',
    UNAUTHORIZED: '登录已过期，要重新登录。',
    UNAVAILABLE: '服务暂时不可用，稍后再试。',
    WRONG_STATE: '这本书现在不能这样做，刷新后再看。',
  },
};

export const api = withApiErrors(createHttpClient(BooksUiService, network.lasting(sameOriginSend())), COPY);
export const backups = withApiErrors(createHttpClient(BackupService, sameOriginSend()), COPY);

/** Whether no call would do better now: no network, a login that ran out, or a service that cannot answer for a while. */
export const unreachable = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.transient || [401, 403, 429].includes(error.status) || error.reason === 'RESTORE_RUNNING');

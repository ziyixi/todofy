/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1. */
import { keeping } from '@ziyixi/offline-shell/quick';
import { ApiError, sameOriginSend, withApiErrors, type ErrorCopy } from '@ziyixi/owner-client';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';

export { ApiError, errorMessage, newRequestId } from '@ziyixi/owner-client';

/** The console's own copy for the reasons it can say more plainly; the rest show the server's message. */
const COPY: ErrorCopy = {
  messages: {
    BAD_REQUEST: '输入不对，请检查后重试。',
    CLIENT_LIMIT: '已经有 64 个密钥，请先撤销不再使用的。',
    CONNECTION_INVALID: 'Dropbox 已经连接，或授权变了；请刷新看现在的状态。',
    CSRF_FAILED: '页面已过期，请刷新后重试。',
    INTERNAL: '服务内部出错，请稍后重试。',
    NOT_CONFIGURED: '还没有连接 Dropbox。',
    NOT_FOUND: '找不到了，可能已经撤销。',
    RESTORE_RUNNING: '正在从备份恢复，完成后再刷新。',
    REVISION_CONFLICT: '状态已变化，请刷新后重试。',
    UNAUTHORIZED: '登录已过期，请刷新页面。',
    UNAVAILABLE: '服务暂时不可用，请稍后重试。',
  },
};

/** The console opens with the overview it showed last. */
export const api = withApiErrors(
  createHttpClient(StorageUiService, keeping(sameOriginSend(), { only: [/\/overview$/, /\/days$/] })),
  COPY,
);

/** Whether a failure is one the owner should read, not a mistake of the page. */
export const isApiError = (error: unknown): error is ApiError => error instanceof ApiError;

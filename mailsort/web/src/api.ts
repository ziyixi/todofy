/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1.
 * Each action keeps its request_id; authorization failures are returned without automatic replay.
 */
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { ErrorReason } from '@ziyixi/proto/mailsort/ui/v2/errors_pb';
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { sameOriginSend, toApiError as toOwnerError, withApiErrors, type ApiError } from '@ziyixi/owner-client';

export {
  ApiError,
  CSRF_HEADER,
  NETWORK_MESSAGE,
  errorMessage,
  listAll,
  newRequestId,
  withRetry,
} from '@ziyixi/owner-client';

/** An ErrorInfo reason the API answers: mailsort.ui.v2's own (errors.proto) or one every API shares (CommonReason). */
export type Reason = Exclude<keyof typeof ErrorReason | keyof typeof CommonReason, 'UNSPECIFIED'>;

/** The UI's own copy for the reasons it explains differently; the rest show the server's LocalizedMessage. */
const MESSAGES: Readonly<Partial<Record<Reason, string>>> = {
  ETAG_MISMATCH: '这一项已在别处修改，请刷新后重试',
  CSRF_FAILED: '请求来源或格式无效，请刷新页面后重试',
  INVALID_LABEL: '分级标签状态无效，请刷新后继续设置',
  CONSOLIDATION_PENDING_WRITES: '等待已有 Gmail 写入完成后再开始整理',
  REPLAY_ACTIVE: '已有回放正在运行，请等待完成',
};

/** Any failure of a call as an ApiError with this UI's copy. */
export function toApiError(error: unknown): ApiError {
  return toOwnerError(error, { messages: MESSAGES });
}

/** MailsortUiService: `api.getLabel({ name: 'labels/newsletter' })` resolves to a Label. */
export const api = withApiErrors(createHttpClient(MailsortUiService, sameOriginSend()), { messages: MESSAGES });

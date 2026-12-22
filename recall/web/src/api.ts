/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1.
 * Each action keeps its request_id; authorization failures are returned without automatic replay.
 */
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { ErrorReason } from '@ziyixi/proto/recall/ui/v1/errors_pb';
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import { keeping } from '@ziyixi/offline-shell/quick';
import { sameOriginSend, toApiError as toOwnerError, withApiErrors, type ApiError } from '@ziyixi/owner-client';

export { ApiError, errorMessage, listAll, newRequestId, withRetry } from '@ziyixi/owner-client';

/** An ErrorInfo reason the API answers: recall.ui.v1's own (errors.proto) or one every API shares (CommonReason). */
export type Reason = Exclude<keyof typeof ErrorReason | keyof typeof CommonReason, 'UNSPECIFIED'>;

/** The UI's own copy for the reasons it explains differently; the rest show the server's LocalizedMessage. */
const MESSAGES: Readonly<Partial<Record<Reason, string>>> = {
  ETAG_MISMATCH: '设置已在别处修改，已载入最新内容',
  CSRF_FAILED: '请求来源或格式无效，请刷新页面后重试',
  QUERY_NOT_SEARCHABLE: '单个汉字搜不到，请多输入一个字',
};

/** Any failure of a call as an ApiError with this UI's copy. */
export function toApiError(error: unknown): ApiError {
  return toOwnerError(error, { messages: MESSAGES });
}

/**
 * RecallUiService: `api.getPage({ name: 'pages/…' })` resolves to a Page. The page opens from the device, so a login
 * that ran out is found and renewed here; no answer is ever kept.
 */
export const api = withApiErrors(createHttpClient(RecallUiService, keeping(sameOriginSend(), { never: [/^/] })), {
  messages: MESSAGES,
});

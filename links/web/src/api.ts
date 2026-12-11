/** Same-origin owner API transport (packages/owner-client): Access cookies, JSON mutations and X-CSRF-Token: 1.
 * Each action keeps its request_id; authorization failures are returned without automatic replay.
 */
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { ErrorReason } from '@ziyixi/proto/links/ui/v1/errors_pb';
import { LinkSchema, type Link } from '@ziyixi/proto/links/ui/v1/link_pb';
import { LinksUiService } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import { readDetail, type Status } from '@ziyixi/proto/rpc-status';
import {
  ApiError,
  sameOriginSend,
  toApiError as toOwnerError,
  withApiErrors,
  type ErrorCopy,
} from '@ziyixi/owner-client';

export { ApiError, errorMessage, newRequestId, withRetry } from '@ziyixi/owner-client';

/** An ErrorInfo reason the API answers: links.ui.v1's own (errors.proto) or one every API shares (CommonReason). */
export type Reason = Exclude<keyof typeof ErrorReason | keyof typeof CommonReason, 'UNSPECIFIED'>;

/** The launcher's own copy for the reasons it explains differently; the rest show the server's LocalizedMessage. */
const COPY: ErrorCopy<Link> = {
  messages: {
    LINK_EXISTS: '这个短链接已存在',
    ETAG_MISMATCH: '这个短链接已在别处修改，已载入最新内容',
    CSRF_FAILED: '请求来源或格式无效，请刷新页面后重试',
    NOT_FOUND: '找不到这个短链接',
  } satisfies Partial<Record<Reason, string>>,
  /** The link an ETAG_MISMATCH or LINK_EXISTS carries. */
  detail: (status: Status) => readDetail(status, LinkSchema),
};

/** The link a failure carries (an ETAG_MISMATCH's or LINK_EXISTS's current link), or null. */
export function conflictLink(error: unknown): Link | null {
  return error instanceof ApiError ? (error as ApiError<Link>).detail : null;
}

/** Any failure of a call as an ApiError with the launcher's copy. */
export function toApiError(error: unknown): ApiError<Link> {
  return toOwnerError(error, COPY);
}

/** LinksUiService: `api.getLink({ name: 'links/gh' })` resolves to a Link. */
export const api = withApiErrors(createHttpClient(LinksUiService, sameOriginSend()), COPY);

/** Every link, page by page (at most LINKS_MAX in all). */
export async function listAll(showDeleted: boolean): Promise<Link[]> {
  const links: Link[] = [];
  let pageToken = '';
  do {
    const page = await api.listLinks({ pageSize: 100, pageToken, showDeleted });
    links.push(...page.links);
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  return links;
}

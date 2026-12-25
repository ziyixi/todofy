// Mail Hero's owner API, mailhero.ui.v2 (proto/mailhero/ui/v2): one handler per rpc of MailHeroUiService, served by the
// kit's transcoder (owner.ts) after the login. A handler reads its request (the
// names, etags, update masks, filters and page tokens the IDL describes), calls the module that does the work
// (api-messages.ts, api-deliveries.ts, api-endpoints.ts, api-settings.ts, api-delivery-stats.ts, api-days.ts: plain
// inputs, D1 rows out) and maps its rows to the API's messages (api-v2-mapping.ts). Every mutation runs under the coordinator's write
// lease (backup.ts withBackupWrite), as before.
//
// Errors are RpcErrors with a reason of mailhero.ui.v2.ErrorReason or common.errors.v1.CommonReason; REASONS gives each
// its google.rpc.Code, its developer message and its Chinese copy. The modules throw HttpError with their own codes
// (shared with the admin bootstrap, deploy/configure-webhook.mjs); refusal() maps each to its reason. A failed call
// to D1, R2 or the coordinator (dependencies.ts) is UNAVAILABLE, as are Mail Hero's own coded failures of those
// dependencies (`scheduler_unavailable`, `logical_capacity`, ...); anything else is a bug, INTERNAL.
import { create } from '@ziyixi/proto/protobuf';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import {
  AttemptBucketSchema,
  AttemptResult,
  DeliveryDaySchema,
  DeliveryHourSchema,
  DeliveryPayloadSchema,
} from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Endpoint_AuthType, EndpointSchema } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import type { ErrorReason } from '@ziyixi/proto/mailhero/ui/v2/errors_pb';
import {
  AnnotateMessagePageResponseSchema,
  AnnotateMessagesResponseSchema,
  CheckEndpointResponse_CheckResult,
  CheckEndpointResponseSchema,
  ListDeliveriesResponseSchema,
  ListDeliveryAttemptsResponseSchema,
  ListEndpointsResponseSchema,
  ListMessagesResponseSchema,
  PreviewRetentionPolicyResponseSchema,
  ResendDeliveryResponseSchema,
  RotateEndpointCredentialResponseSchema,
  SendMessageResponseSchema,
  SummarizeDeliveriesResponseSchema,
  SummarizeDeliveryAttemptsRequest_Granularity,
  SummarizeDeliveryAttemptsResponseSchema,
  SummarizeMessagesResponseSchema,
  TestEndpointResponseSchema,
  UnblockEndpointResponseSchema,
  type ListMessagesRequest,
  type MailHeroUiService,
  type SummarizeMessagesRequest,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import {
  MessageDaySchema,
  MessageHourSchema,
  MessageSchema,
  ReceiveMode,
} from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { SettingsSchema } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import {
  FilterError,
  instantOf,
  parseFilter,
  restrictionsBy,
  type Filter,
  type Restriction,
} from '@ziyixi/proto/field-filter';
import { FieldMaskError, updatePaths } from '@ziyixi/proto/field-mask';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { decodePageToken, encodePageToken, PageTokenError, type PageParameters } from '@ziyixi/proto/page-token';
import { Code, errorDetail, RpcError, type ErrorDetail } from '@ziyixi/proto/rpc-status';
import type { JsonValue } from '@ziyixi/proto/protobuf';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import type { Env } from './types.ts';
import { withBackupWrite } from './backup.ts';
import { DependencyError } from './dependencies.ts';
import { HttpError } from './security.ts';
import { type Cursor, type Row } from './api-common.ts';
import {
  clearMessageContent,
  DELIVERY_STATES,
  getMessage,
  listMessages,
  markRead,
  PARSE_STATES,
  readMessageContent,
  readMessageExcerpt,
  reparseMessage,
  sendMessage,
  type MessageFilter,
  type MessageQuery,
} from './api-messages.ts';
import { deliveryDays, deliveryHours, messageDays, messageHours, type DeliveryCounts } from './api-days.ts';
import { namedNotes, pageNotes } from './api-notes.ts';
import {
  changeDelivery,
  getAttempt,
  getDelivery,
  listAttempts,
  listDeliveries,
  readPayload,
  type AttemptResultName,
  type DeliveryFilter,
  resendDelivery,
} from './api-deliveries.ts';
import {
  checkEndpoint,
  createEndpoint,
  getEndpoint,
  listEndpoints,
  rotateCredential,
  testEndpoint,
  unblockEndpoint,
  updateEndpoint,
} from './api-endpoints.ts';
import { currentSettings, overview, patchSettings, previewRetention, setupStatus } from './api-settings.ts';
import { deliveryRange, deliveryStats, type Counts, type DeliveryRange } from './api-delivery-stats.ts';
import {
  API_PREFIX,
  bytes,
  days,
  etagOf,
  int,
  iso,
  nameOf,
  text,
  toAttempt,
  toContent,
  toDelivery,
  toEndpoint,
  toExcerpt,
  toMessage,
  toNote,
  toOverview,
  toSettings,
  toSetupStatus,
  ts,
} from './api-v2-mapping.ts';

export { API_PREFIX, etagOf };

/** What every handler gets: the bindings, each call of them limited (dependencies.ts). */
type Call = OwnerCall<Env>;

/** Whom an action is recorded for (request_id is one owner's): the one owner, whichever of their logins was used. */
const ownerOf = ({ env }: Call): string => env.ACCESS_OWNER.trim().toLowerCase();

// ---- errors --------------------------------------------------------------------------------------------------------

/** An ErrorInfo reason Mail Hero answers: its own (mailhero.ui.v2.ErrorReason) or one every API shares. */
export type Reason = Exclude<keyof typeof ErrorReason | keyof typeof CommonReason, 'UNSPECIFIED'>;

/**
 * Each reason's code (errors.proto lists the same), its developer message and the owner's copy (the LocalizedMessage),
 * besides the common ones. Exhaustive: a new ErrorReason fails the typecheck until it is mapped here.
 */
export const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
  ...COMMON_REASONS,
  ETAG_MISMATCH: {
    code: Code.ABORTED,
    message: 'the resource changed since the etag',
    zh: '状态已改变，请刷新后重试',
  },
  REQUEST_ID_REUSED: {
    code: Code.INVALID_ARGUMENT,
    message: 'the request_id was used for another request',
    zh: '操作 ID 已用于不同请求',
  },
  MAINTENANCE: {
    code: Code.UNAVAILABLE,
    message: 'maintenance mode accepts no changes',
    zh: '维护模式暂不接受修改，请稍后重试',
  },
  BACKUP_IN_PROGRESS: {
    code: Code.UNAVAILABLE,
    message: 'a backup snapshot holds the write lease',
    zh: '备份快照期间暂不接受修改；新邮件仍会归档',
  },
  CONTENT_DELETED: { code: Code.FAILED_PRECONDITION, message: 'the content was deleted', zh: '内容已删除' },
  RAW_EXPIRED: {
    code: Code.FAILED_PRECONDITION,
    message: 'the raw message expired',
    zh: '原件已按保留策略清理；已提取的正文仍可查看',
  },
  ATTACHMENT_OMITTED: {
    code: Code.FAILED_PRECONDITION,
    message: 'the attachment has no stored copy',
    zh: '该附件未保存独立副本',
  },
  CONTENT_UNAVAILABLE: {
    code: Code.UNAVAILABLE,
    message: 'a stored object of the message did not load',
    zh: '邮件内容对象暂不可用，原件仍保留',
  },
  PAYLOAD_UNAVAILABLE: {
    code: Code.UNAVAILABLE,
    message: 'the frozen request did not load',
    zh: '冻结请求对象暂不可用',
  },
  NOT_REPARSABLE: {
    code: Code.FAILED_PRECONDITION,
    message: 'the message cannot be parsed again',
    zh: '该邮件暂不能重新解析',
  },
  NOT_RETRYABLE: {
    code: Code.FAILED_PRECONDITION,
    message: 'the delivery cannot be retried in its state',
    zh: '该事件暂不能重试',
  },
  RETRY_WINDOW_CLOSED: {
    code: Code.FAILED_PRECONDITION,
    message: 'the request is gone or the retry window closed',
    zh: '内容不可用或事件重试期限已过',
  },
  NOT_CANCELLABLE: {
    code: Code.FAILED_PRECONDITION,
    message: 'the delivery is being sent or has ended',
    zh: '发送中或已完成的事件无法取消',
  },
  MESSAGE_NOT_READY: {
    code: Code.FAILED_PRECONDITION,
    message: 'the message is not parsed',
    zh: '邮件尚未解析成功，暂不能投递',
  },
  DELIVERY_EXISTS: {
    code: Code.ALREADY_EXISTS,
    message: 'the message has a delivery already',
    zh: '这封邮件已有投递；请在投递详情中重新发送',
  },
  ENDPOINT_UNAVAILABLE: { code: Code.FAILED_PRECONDITION, message: 'the target was archived', zh: '目标已不可用' },
  MESSAGE_CHANGED: {
    code: Code.ABORTED,
    message: 'the message changed while its event was made',
    zh: '邮件状态已改变，请重试',
  },
  INVALID_RESEND: {
    code: Code.FAILED_PRECONDITION,
    message: 'the event does not belong to the message',
    zh: '该事件不能重新发送',
  },
  INVALID_PAYLOAD: {
    code: Code.FAILED_PRECONDITION,
    message: 'the message cannot make a valid event',
    zh: '这封邮件无法生成有效的投递内容（主题和正文为空，或内容超出限制）',
  },
  INVALID_TARGET: {
    code: Code.INVALID_ARGUMENT,
    message: 'the display name or URI is not valid',
    zh: '名称或 Webhook URL 无效',
  },
  TARGET_NOT_ALLOWED: {
    code: Code.INVALID_ARGUMENT,
    message: 'the target is not an allowed public HTTPS host',
    zh: '目标必须是部署时允许的公网 HTTPS 域名',
  },
  AUTH_REQUIRED: {
    code: Code.INVALID_ARGUMENT,
    message: 'a target needs Bearer or Basic authentication',
    zh: '公网 webhook 必须配置 Bearer 或 Basic 认证',
  },
  INVALID_CREDENTIAL: {
    code: Code.INVALID_ARGUMENT,
    message: 'the credential is not valid',
    zh: '认证值无效：最多 4096 字节且不含换行；Bearer token 为不含空格的可打印 ASCII，Basic 为 username:password',
  },
  CREDENTIAL_REQUIRED: {
    code: Code.INVALID_ARGUMENT,
    message: 'a new origin or authentication type needs the credential',
    zh: '新 origin 或认证方式需要重新输入认证值',
  },
  NO_CREDENTIAL: {
    code: Code.FAILED_PRECONDITION,
    message: 'the target has no credential',
    zh: '此目标没有可轮换的认证值',
  },
  TOO_MANY_REVISIONS: {
    code: Code.FAILED_PRECONDITION,
    message: 'too many revisions on the origin',
    zh: '历史认证版本过多，需要分批维护后再轮换',
  },
  INVALID_RETENTION_POLICY: {
    code: Code.INVALID_ARGUMENT,
    message: 'a retention period breaks a rule',
    zh: '保留策略无效：天数为 1–3650，去重记录至少 90 天，原件不能长于正文，已处理异常邮件不能短于正文',
  },
  RETENTION_CONFIRMATION_REQUIRED: {
    code: Code.FAILED_PRECONDITION,
    message: 'the retention change needs a confirmed preview',
    zh: '启用、缩短或应用历史保留策略前需要预览并确认',
  },
  ENDPOINT_REQUIRED: {
    code: Code.FAILED_PRECONDITION,
    message: 'forward mode needs a current target',
    zh: '自动投递需要先选择 webhook 目标',
  },
  INVALID_TIME_RANGE: {
    code: Code.INVALID_ARGUMENT,
    message: 'the time range is not valid',
    zh: '时间范围无效或过长',
  },
  INVALID_TIME_ZONE: { code: Code.INVALID_ARGUMENT, message: 'the time zone is not usable', zh: '时区无效' },
};

export function isReason(value: string): value is Reason {
  return Object.hasOwn(REASONS, value);
}

/**
 * The RpcError of `reason`; `httpStatus` overrides its code's status (410 on a download of content that is gone), and
 * `details` are typed details after the google.rpc ones (ETAG_MISMATCH's current resource).
 */
export function mhError(
  reason: Reason,
  init: {
    metadata?: Record<string, string>;
    httpStatus?: number;
    headers?: Record<string, string>;
    details?: readonly ErrorDetail[];
  } = {},
): RpcError {
  const { code, message } = REASONS[reason];
  return new RpcError(code, reason, message, init);
}

function bad(): never {
  throw mhError('BAD_REQUEST');
}

/**
 * The codes the modules (and the pipeline they call) throw that are not a reason's name in lower case. Every code they
 * throw is listed here or is a reason's name (test/native-api-v2.test.mjs scans the sources): a code nobody mapped is
 * INTERNAL, never a reason guessed from its HTTP status, which could tell the owner something untrue.
 */
const ALIASES: Readonly<Record<string, Reason>> = {
  not_found: 'NOT_FOUND',
  message_not_found: 'NOT_FOUND',
  invalid_request: 'BAD_REQUEST',
  version_conflict: 'ETAG_MISMATCH',
  action_conflict: 'REQUEST_ID_REUSED',
  parsed_content_unavailable: 'CONTENT_UNAVAILABLE',
  invalid_replay: 'INVALID_RESEND',
  backup_unavailable: 'UNAVAILABLE',
};
/** The `rule` of each retention policy code (errors.proto INVALID_RETENTION_POLICY). */
const RETENTION_RULES = new Set(['days_range', 'ledger_minimum', 'raw_after_content', 'resolved_before_content']);
/** Reasons a download answers with 410 Gone, as before. */
const GONE: ReadonlySet<Reason> = new Set(['CONTENT_DELETED', 'RAW_EXPIRED', 'ATTACHMENT_OMITTED']);

/**
 * The reason of a module's code: `retention_<rule>` for a rule of RETENTION_RULES, a reason's name in lower case, or
 * an alias. Null for any other code (fromHttpError answers INTERNAL).
 */
export function codeReason(code: string): Reason | null {
  if (code.startsWith('retention_') && RETENTION_RULES.has(code.slice('retention_'.length)))
    return 'INVALID_RETENTION_POLICY';
  const upper = code.toUpperCase();
  if (code === upper.toLowerCase() && isReason(upper) && upper !== 'INTERNAL') return upper;
  return Object.hasOwn(ALIASES, code) ? (ALIASES[code] ?? null) : null;
}

/** The RpcError of a module's HttpError, by its code only (codeReason); an unmapped code is INTERNAL. */
export function fromHttpError(error: HttpError, download = false): RpcError {
  const reason = codeReason(error.code) ?? 'INTERNAL';
  if (reason === 'INVALID_RETENTION_POLICY')
    return mhError(reason, { metadata: { rule: error.code.slice('retention_'.length) } });
  return mhError(reason, download && GONE.has(reason) ? { httpStatus: 410 } : {});
}

/** Mail Hero's own coded failure of a dependency (the coordinator, capacity, a lease): `scheduler_unavailable`... */
const CODED_FAILURE = /^[a-z][a-z0-9_]{0,63}$/;

/** The refusal an error of Mail Hero's modules means; undefined for any other, which is a bug. */
export function refusal(error: unknown): RpcError | undefined {
  if (error instanceof HttpError) return fromHttpError(error);
  if (error instanceof DependencyError) return mhError('UNAVAILABLE');
  if (error instanceof Error && error.message === 'credential_key_not_configured') return mhError('NOT_CONFIGURED');
  if (error instanceof Error && CODED_FAILURE.test(error.message)) return mhError('UNAVAILABLE');
  return undefined;
}

// ---- names, etags, pages -------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The UUID of `<collection>/<uuid>` (lower case); BAD_REQUEST for anything else. */
export function idOf(name: string, collection: 'messages' | 'deliveries' | 'endpoints', child = ''): string {
  const prefix = `${collection}/`;
  if (!name.startsWith(prefix) || !name.endsWith(child)) bad();
  const id = name.slice(prefix.length, name.length - child.length).toLowerCase();
  return UUID.test(id) ? id : bad();
}

/** The version an etag names: BAD_REQUEST for an empty one or a string Mail Hero never wrote. */
function versionOf(etag: string): number {
  if (!/^[1-9][0-9]{0,15}$/.test(etag) || !Number.isSafeInteger(Number(etag))) bad();
  return Number(etag);
}

/** AIP-158: 0 is the default (50), a negative size is BAD_REQUEST, a larger one than MAX_PAGE is read as MAX_PAGE. */
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 100;
function pageSize(size: number): number {
  if (size < 0) bad();
  return size === 0 ? DEFAULT_PAGE : Math.min(size, MAX_PAGE);
}
function decodeToken(token: string, parameters: PageParameters): JsonValue | null {
  if (token === '') return null;
  try {
    return decodePageToken(token, parameters);
  } catch (error) {
    if (error instanceof PageTokenError) bad();
    throw error;
  }
}
/** The keyset cursor of a page token, checked: a valid time and a UUID. */
function cursorOf(token: string, parameters: PageParameters): Cursor | null {
  const value = decodeToken(token, parameters);
  if (value === null) return null;
  const { t, i } = (typeof value === 'object' && !Array.isArray(value) ? value : {}) as {
    t?: unknown;
    i?: unknown;
  };
  if (typeof t !== 'string' || !Number.isFinite(Date.parse(t)) || typeof i !== 'string' || !UUID.test(i)) return bad();
  return { time: t, id: i };
}
function tokenOf(cursor: Cursor | null, parameters: PageParameters): string {
  return cursor === null ? '' : encodePageToken({ t: cursor.time, i: cursor.id }, parameters);
}

// ---- filters -------------------------------------------------------------------------------------------------------

/** The longest filter a list takes, in characters. */
export const FILTER_MAX = 400;

/** Reads a filter with `read`; what the grammar (proto/ts/field-filter.ts) or the list refuses is BAD_REQUEST. */
function reading<T>(filter: string, read: (parsed: Filter) => T): T {
  try {
    return read(parseFilter(filter, FILTER_MAX));
  } catch (error) {
    if (error instanceof FilterError) bad();
    throw error;
  }
}
/** The names an AttemptResult takes in a filter, lower-cased as enumValue compares them. */
const RESULT_NAMES = Object.keys(AttemptResult)
  .filter((name) => name !== 'UNSPECIFIED')
  .map((name) => name.toLowerCase());
/** A bare upper-case enum name in `names` (lower-cased), else BAD_REQUEST. */
function enumValue(restriction: Restriction | undefined, names: readonly string[]): string | null {
  if (restriction === undefined) return null;
  const name = restriction.value.toLowerCase();
  if (restriction.quoted || restriction.value !== restriction.value.toUpperCase() || !names.includes(name)) bad();
  return name;
}

/** A filter's time restriction as ISO UTC; null when the filter leaves it out. */
function isoInstant(restriction: Restriction | undefined): string | null {
  return restriction === undefined ? null : new Date(instantOf(restriction)).toISOString();
}

/** ListMessages' and SummarizeMessages' filter (mail_hero_ui_service.proto). */
const messageFilter = (filter: string): MessageFilter =>
  reading(filter, ({ literals, restrictions }) => {
    if (literals.length > 1) bad();
    const by = restrictionsBy(restrictions, {
      delivery_state: ['='],
      parse_state: ['='],
      has_attachments: ['='],
      receive_time: ['>=', '<=', '<'],
    });
    const attachment = by.get('has_attachments =');
    if (attachment !== undefined && (attachment.quoted || !['true', 'false'].includes(attachment.value))) bad();
    const literal = literals[0]?.trim().toLocaleLowerCase() ?? '';
    return {
      search: literal === '' ? null : literal,
      deliveryState: enumValue(by.get('delivery_state ='), ['unarranged', ...DELIVERY_STATES]),
      parseState: enumValue(by.get('parse_state ='), PARSE_STATES),
      hasAttachment: attachment === undefined ? null : attachment.value === 'true',
      receivedAfter: isoInstant(by.get('receive_time >=')),
      receivedBefore: isoInstant(by.get('receive_time <=')),
      receivedUntil: isoInstant(by.get('receive_time <')),
    };
  });

/** The page that ListMessages answers. */
const messagePage = (asked: Pick<ListMessagesRequest, 'filter' | 'pageSize' | 'pageToken'>): MessageQuery => ({
  ...messageFilter(asked.filter),
  limit: pageSize(asked.pageSize),
  cursor: cursorOf(asked.pageToken, { filter: asked.filter }),
});

/** ListDeliveries' and SummarizeDeliveries' filter. */
const deliveryFilter = (filter: string): DeliveryFilter =>
  reading(filter, ({ literals, restrictions }) => {
    if (literals.length > 0) bad();
    const by = restrictionsBy(restrictions, {
      state: ['='],
      waiting: ['='],
      message: ['='],
      create_time: ['>=', '<'],
      attempt_result: ['='],
      attempt_finish_time: ['>=', '<'],
    });
    const message = by.get('message =');
    if (message !== undefined && !message.quoted) bad();
    const waiting = by.get('waiting =');
    if (waiting !== undefined && (waiting.quoted || waiting.value !== 'true')) bad();
    const resultName = enumValue(by.get('attempt_result ='), RESULT_NAMES);
    const result = resultName === null ? null : (resultName.toUpperCase() as AttemptResultName);
    const from = by.get('attempt_finish_time >='),
      to = by.get('attempt_finish_time <');
    // The drill-down needs all three; a range without a result, or a result without its range, is refused.
    if ((result === null) !== (from === undefined) || (from === undefined) !== (to === undefined)) bad();
    return {
      state: enumValue(by.get('state ='), DELIVERY_STATES),
      waiting: waiting !== undefined,
      messageID: message === undefined ? null : idOf(message.value, 'messages'),
      result,
      range: from === undefined || to === undefined ? null : deliveryRange(instantOf(from), instantOf(to)),
      createdFrom: isoInstant(by.get('create_time >=')),
      createdUntil: isoInstant(by.get('create_time <')),
    };
  });

/** The stretch whose hours a summary was asked for: two local days at most; null when it was asked for the days. */
function hoursAsked({
  hoursStartTime,
  hoursEndTime,
}: Pick<SummarizeMessagesRequest, 'hoursStartTime' | 'hoursEndTime'>): DeliveryRange | null {
  const [from, to] = [iso(hoursStartTime), iso(hoursEndTime)];
  if (from === null && to === null) return null;
  return deliveryRange(Date.parse(from ?? bad()), Date.parse(to ?? bad()), 2);
}

// ---- handlers ------------------------------------------------------------------------------------------------------

/** Runs a mutation under the coordinator's write lease (a backup snapshot excludes it: BACKUP_IN_PROGRESS). */
function mutate<T>(ctx: Call, run: () => Promise<T>): Promise<T> {
  return withBackupWrite(ctx.env, run);
}

/**
 * Runs `run`, a mutation guarded by an etag; a stale etag is ETAG_MISMATCH with the resource as it is now as a detail
 * (AIP-154, errors.proto), which `current` reads: one indexed D1 read (two for ResendDelivery), only on a mismatch. A
 * resource that is gone by then is ETAG_MISMATCH without it; another failure of that read is that failure's reason.
 */
async function withCurrent<T>(run: () => Promise<T>, current: () => Promise<ErrorDetail>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof HttpError) || codeReason(error.code) !== 'ETAG_MISMATCH') throw error;
    let detail: ErrorDetail;
    try {
      detail = await current();
    } catch (failure) {
      if (failure instanceof HttpError && codeReason(failure.code) === 'NOT_FOUND') throw mhError('ETAG_MISMATCH');
      throw failure;
    }
    throw mhError('ETAG_MISMATCH', { details: [detail] });
  }
}
const messageNow = (env: Env, id: string) => async () =>
  errorDetail(MessageSchema, toMessage(await getMessage(env, id)));
const endpointNow = (env: Env, id: string) => async () =>
  errorDetail(EndpointSchema, toEndpoint(await getEndpoint(env, id)));
const settingsNow = (env: Env) => async () => errorDetail(SettingsSchema, toSettings(await currentSettings(env)));
/** An AIP-134 update's paths: an explicit list (no mask, an empty one or `*` is BAD_REQUEST here, see the IDL). */
function maskPaths(
  mask: { readonly paths: readonly string[] } | undefined,
  required: boolean,
): readonly string[] | '*' {
  let paths: '*' | readonly string[];
  try {
    paths = updatePaths(mask);
  } catch (error) {
    if (error instanceof FieldMaskError) bad();
    throw error;
  }
  if (paths === '*' && required) bad();
  return paths;
}

export const handlers: ServiceHandlers<ShapeOf<typeof MailHeroUiService>, Call> = {
  async getOverview(request, { env }) {
    if (request.name !== 'overview') throw mhError('NOT_FOUND');
    return toOverview(await overview(env));
  },

  async getSetupStatus(request, { env }) {
    if (request.name !== 'setupStatus') throw mhError('NOT_FOUND');
    return toSetupStatus(await setupStatus(env));
  },

  async getSettings(request, { env }) {
    if (request.name !== 'settings') throw mhError('NOT_FOUND');
    return toSettings(await currentSettings(env));
  },

  async updateSettings(request, ctx) {
    const settings = request.settings ?? bad();
    if (settings.name !== 'settings') throw mhError('NOT_FOUND');
    const paths = maskPaths(request.updateMask, true) as readonly string[];
    const expected = versionOf(settings.etag);
    const input: Row = {};
    for (const path of paths) {
      switch (path) {
        case 'mode':
          input.mode = nameOf(ReceiveMode, settings.mode) ?? bad();
          break;
        case 'current_endpoint':
          input.current_endpoint_id =
            settings.currentEndpoint === '' ? null : idOf(settings.currentEndpoint, 'endpoints');
          break;
        case 'send_paused':
          input.send_paused = settings.sendPaused;
          break;
        case 'raw_retention_days':
          input.raw_retention_days = settings.rawRetentionDays ?? null;
          break;
        case 'content_retention_days':
          input.content_retention_days = settings.contentRetentionDays ?? null;
          break;
        case 'ledger_retention_days':
          input.ledger_retention_days = settings.ledgerRetentionDays;
          break; // 0: days_range
        case 'resolved_retention_days':
          input.resolved_retention_days = settings.resolvedRetentionDays ?? null;
          break;
        default:
          break; // output-only fields (the transcoder refused unknown ones): ignored, AIP-203
      }
    }
    return withCurrent(
      () =>
        mutate(ctx, async () =>
          toSettings(
            await patchSettings(ctx.env, ownerOf(ctx), {
              input,
              expected,
              confirmation: request.retentionConfirmation || null,
              applyExisting: request.applyExisting,
            }),
          ),
        ),
      settingsNow(ctx.env),
    );
  },

  async previewRetentionPolicy(request, ctx) {
    if (request.name !== 'settings') throw mhError('NOT_FOUND');
    const value = await previewRetention(ctx.env, ownerOf(ctx), {
      raw_retention_days: request.rawRetentionDays ?? null,
      content_retention_days: request.contentRetentionDays ?? null,
      ledger_retention_days: request.ledgerRetentionDays,
      resolved_retention_days: request.resolvedRetentionDays ?? null,
      apply_existing: request.applyExisting,
    });
    return create(PreviewRetentionPolicyResponseSchema, {
      etag: etagOf(int(value.version)),
      rawRetentionDays: days(value.raw_retention_days),
      contentRetentionDays: days(value.content_retention_days),
      ledgerRetentionDays: int(value.ledger_retention_days),
      resolvedRetentionDays: days(value.resolved_retention_days),
      applyExisting: value.apply_existing,
      historicalMessageCount: int(value.historical_messages),
      safeTerminalMessageCount: int(value.safe_terminal_messages),
      historicalContentBytes: bytes(value.historical_content_bytes),
      resolvedMessageCount: int(value.resolved_messages),
      candidateCount: int(value.candidates),
      expireTime: ts(value.expires_at),
      confirmationToken: text(value.preview_token),
    });
  },

  async listMessages(request, { env }) {
    const page = await listMessages(env, messagePage(request));
    return create(ListMessagesResponseSchema, {
      messages: page.items.map(toMessage),
      nextPageToken: tokenOf(page.next, { filter: request.filter }),
    });
  },

  async summarizeMessages(request, { env }) {
    const filter = messageFilter(request.filter);
    const range = hoursAsked(request);
    if (range !== null) {
      const hours = await messageHours(env, filter, range);
      return create(SummarizeMessagesResponseSchema, {
        hours: hours.map((row) => create(MessageHourSchema, { startTime: ts(row.start), messageCount: row.count })),
      });
    }
    const { start, days } = await messageDays(env, filter, request.timeZone || 'UTC');
    return create(SummarizeMessagesResponseSchema, {
      startTime: ts(start),
      days: days.map((row) => create(MessageDaySchema, { day: row.day, messageCount: row.count })),
    });
  },

  async annotateMessages(request, { env }) {
    const ids = [...new Set(request.names)].map((name) => idOf(name, 'messages'));
    if (ids.length === 0 || ids.length > MAX_PAGE) bad();
    const { notes, ...known } = await namedNotes(env, ids);
    return create(AnnotateMessagesResponseSchema, { notes: notes.map(toNote), ...known });
  },

  async annotateMessagePage(request, { env }) {
    const { notes, ...known } = await pageNotes(env, messagePage(request));
    return create(AnnotateMessagePageResponseSchema, { notes: notes.map(toNote), ...known });
  },

  async getMessage(request, { env }) {
    return toMessage(await getMessage(env, idOf(request.name, 'messages')));
  },

  async updateMessage(request, ctx) {
    const message = request.message ?? bad();
    const id = idOf(message.name, 'messages');
    const paths = maskPaths(request.updateMask, false);
    const expected = versionOf(message.etag);
    if (paths !== '*' && !paths.includes('read')) return toMessage(await getMessage(ctx.env, id)); // nothing the owner sets
    return withCurrent(
      () => mutate(ctx, async () => toMessage(await markRead(ctx.env, id, expected, message.read))),
      messageNow(ctx.env, id),
    );
  },

  async getMessageContent(request, { env }) {
    const id = idOf(request.name, 'messages', '/content');
    return toContent(id, await readMessageContent(env, id));
  },

  async getMessageExcerpt(request, { env }) {
    if (request.maxChars < 0) bad();
    const id = idOf(request.name, 'messages');
    return toExcerpt(await readMessageExcerpt(env, id), request.maxChars);
  },

  async sendMessage(request, ctx) {
    const id = idOf(request.name, 'messages'),
      endpointID = idOf(request.endpoint, 'endpoints');
    return mutate(ctx, async () =>
      create(SendMessageResponseSchema, {
        delivery: toDelivery(await sendMessage(ctx.env, ownerOf(ctx), id, endpointID, request.requestId)),
      }),
    );
  },

  async reparseMessage(request, ctx) {
    const id = idOf(request.name, 'messages');
    return mutate(ctx, async () => toMessage(await reparseMessage(ctx.env, ownerOf(ctx), id, request.requestId)));
  },

  async clearMessageContent(request, ctx) {
    const id = idOf(request.name, 'messages'),
      expected = versionOf(request.etag);
    return withCurrent(
      () =>
        mutate(ctx, async () =>
          toMessage(await clearMessageContent(ctx.env, ownerOf(ctx), id, expected, request.requestId)),
        ),
      messageNow(ctx.env, id),
    );
  },

  async listDeliveries(request, { env }) {
    const parameters = { filter: request.filter };
    const page = await listDeliveries(env, {
      ...deliveryFilter(request.filter),
      limit: pageSize(request.pageSize),
      cursor: cursorOf(request.pageToken, parameters),
    });
    return create(ListDeliveriesResponseSchema, {
      deliveries: page.items.map(toDelivery),
      nextPageToken: tokenOf(page.next, parameters),
    });
  },

  async summarizeDeliveries(request, { env }) {
    const filter = deliveryFilter(request.filter);
    const counts = ({ delivered, waiting, failed, cancelled }: DeliveryCounts) => ({
      deliveredCount: delivered,
      waitingCount: waiting,
      failedCount: failed,
      cancelledCount: cancelled,
    });
    const range = hoursAsked(request);
    if (range !== null) {
      const hours = await deliveryHours(env, filter, range);
      return create(SummarizeDeliveriesResponseSchema, {
        hours: hours.map((row) => create(DeliveryHourSchema, { startTime: ts(row.start), ...counts(row) })),
      });
    }
    const { start, days } = await deliveryDays(env, filter, request.timeZone || 'UTC');
    return create(SummarizeDeliveriesResponseSchema, {
      startTime: ts(start),
      days: days.map((row) => create(DeliveryDaySchema, { day: row.day, ...counts(row) })),
    });
  },

  async getDelivery(request, { env }) {
    return toDelivery(await getDelivery(env, idOf(request.name, 'deliveries')));
  },

  async retryDelivery(request, ctx) {
    const id = idOf(request.name, 'deliveries');
    return mutate(ctx, async () =>
      toDelivery(await changeDelivery(ctx.env, ownerOf(ctx), id, 'retry', request.requestId)),
    );
  },

  async cancelDelivery(request, ctx) {
    const id = idOf(request.name, 'deliveries');
    return mutate(ctx, async () =>
      toDelivery(await changeDelivery(ctx.env, ownerOf(ctx), id, 'cancel', request.requestId)),
    );
  },

  async resendDelivery(request, ctx) {
    const id = idOf(request.name, 'deliveries'),
      endpointID = idOf(request.endpoint, 'endpoints'),
      expected = versionOf(request.messageEtag);
    // message_etag is the delivery's message's: a mismatch carries that Message.
    return withCurrent(
      () =>
        mutate(ctx, async () =>
          create(ResendDeliveryResponseSchema, {
            delivery: toDelivery(
              await resendDelivery(ctx.env, ownerOf(ctx), id, {
                endpointID,
                expectedVersion: expected,
                actionID: request.requestId,
              }),
            ),
          }),
        ),
      async () => messageNow(ctx.env, text((await getDelivery(ctx.env, id)).message_id))(),
    );
  },

  async listDeliveryAttempts(request, { env }) {
    const id = idOf(request.parent, 'deliveries');
    const parameters = { parent: request.parent };
    const before = decodeToken(request.pageToken, parameters);
    if (before !== null && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1)) bad();
    const page = await listAttempts(env, id, pageSize(request.pageSize), before);
    return create(ListDeliveryAttemptsResponseSchema, {
      deliveryAttempts: page.items.map((row) => toAttempt(id, row)),
      nextPageToken: page.next === null ? '' : encodePageToken(page.next, parameters),
    });
  },

  async getDeliveryAttempt(request, { env }) {
    const match = /^(deliveries\/[^/]+)\/attempts\/([1-9][0-9]{0,8})$/.exec(request.name) ?? bad();
    const id = idOf(match[1] ?? bad(), 'deliveries');
    return toAttempt(id, await getAttempt(env, id, Number(match[2])));
  },

  async getDeliveryPayload(request, { env }) {
    const id = idOf(request.name, 'deliveries', '/payload');
    const payload = await readPayload(env, id);
    return create(DeliveryPayloadSchema, {
      name: `deliveries/${id}/payload`,
      body: payload.body ?? '',
      bodySha256: payload.sha256,
    });
  },

  async summarizeDeliveryAttempts(request, { env }) {
    if (request.parent !== 'deliveries/-') throw mhError('NOT_FOUND');
    const bucket = request.granularity === SummarizeDeliveryAttemptsRequest_Granularity.HOUR ? 'hour' : 'day';
    const value = await deliveryStats(env, {
      from: iso(request.startTime) ?? bad(),
      to: iso(request.endTime) ?? bad(),
      bucket,
      tz: request.timeZone || 'UTC',
    });
    const counts = (row: Counts) => ({
      succeededCount: int(row.succeeded),
      retriedCount: int(row.retried),
      failedCount: int(row.failed),
      unknownCount: int(row.unknown),
    });
    return create(SummarizeDeliveryAttemptsResponseSchema, {
      startTime: ts(value.from),
      endTime: ts(value.to),
      granularity:
        bucket === 'hour'
          ? SummarizeDeliveryAttemptsRequest_Granularity.HOUR
          : SummarizeDeliveryAttemptsRequest_Granularity.DAY,
      timeZone: text(value.time_zone),
      totals: counts(value.totals),
      buckets: value.buckets.map((item) =>
        create(AttemptBucketSchema, { startTime: ts(item.start), endTime: ts(item.end), counts: counts(item) }),
      ),
    });
  },

  async listEndpoints(request, { env }) {
    const parameters = {};
    const page = await listEndpoints(env, pageSize(request.pageSize), cursorOf(request.pageToken, parameters));
    return create(ListEndpointsResponseSchema, {
      endpoints: page.items.map(toEndpoint),
      nextPageToken: tokenOf(page.next, parameters),
    });
  },

  async getEndpoint(request, { env }) {
    return toEndpoint(await getEndpoint(env, idOf(request.name, 'endpoints')));
  },

  async createEndpoint(request, ctx) {
    const endpoint = request.endpoint ?? bad();
    const input: Row = {
      label: endpoint.displayName,
      url: endpoint.uri,
      credential: endpoint.credential,
      paused: endpoint.paused,
      ...(endpoint.authType === Endpoint_AuthType.UNSPECIFIED
        ? {}
        : { auth_type: nameOf(Endpoint_AuthType, endpoint.authType) ?? bad() }),
      ...(endpoint.ratePerMinute === 0 ? {} : { rate_per_minute: endpoint.ratePerMinute }),
      ...(endpoint.timeoutSeconds === 0 ? {} : { timeout_seconds: endpoint.timeoutSeconds }),
    };
    return mutate(ctx, async () => toEndpoint(await createEndpoint(ctx.env, ownerOf(ctx), input, request.requestId)));
  },

  async updateEndpoint(request, ctx) {
    const endpoint = request.endpoint ?? bad();
    const id = idOf(endpoint.name, 'endpoints');
    const paths = maskPaths(request.updateMask, true) as readonly string[];
    const expected = versionOf(endpoint.etag);
    const input: Row = {};
    for (const path of paths) {
      switch (path) {
        case 'display_name':
          input.label = endpoint.displayName;
          break;
        case 'uri':
          input.url = endpoint.uri;
          break;
        case 'auth_type':
          input.auth_type =
            endpoint.authType === Endpoint_AuthType.UNSPECIFIED
              ? 'bearer'
              : (nameOf(Endpoint_AuthType, endpoint.authType) ?? bad());
          break;
        case 'credential':
          input.credential = endpoint.credential;
          break;
        case 'rate_per_minute':
          input.rate_per_minute = endpoint.ratePerMinute || 2;
          break;
        case 'timeout_seconds':
          input.timeout_seconds = endpoint.timeoutSeconds || 20;
          break;
        case 'paused':
          input.paused = endpoint.paused;
          break;
        default:
          break; // output-only fields: ignored (AIP-203)
      }
    }
    return withCurrent(
      () => mutate(ctx, async () => toEndpoint(await updateEndpoint(ctx.env, id, input, expected))),
      endpointNow(ctx.env, id),
    );
  },

  async rotateEndpointCredential(request, ctx) {
    const id = idOf(request.name, 'endpoints'),
      expected = versionOf(request.etag);
    return withCurrent(
      () =>
        mutate(ctx, async () => {
          const result = await rotateCredential(ctx.env, id, request.credential, expected);
          return create(RotateEndpointCredentialResponseSchema, {
            endpoint: toEndpoint(result.endpoint),
            affectedRevisionCount: result.affected,
          });
        }),
      endpointNow(ctx.env, id),
    );
  },

  async unblockEndpoint(request, ctx) {
    const id = idOf(request.name, 'endpoints'),
      expected = versionOf(request.etag);
    return withCurrent(
      () =>
        mutate(ctx, async () => {
          const result = await unblockEndpoint(ctx.env, ownerOf(ctx), id, expected, request.requestId || null);
          return create(UnblockEndpointResponseSchema, {
            endpoint: toEndpoint(result.endpoint),
            affectedRevisionCount: result.affected,
          });
        }),
      endpointNow(ctx.env, id),
    );
  },

  async checkEndpoint(request, { env }) {
    const allowed = await checkEndpoint(env, idOf(request.name, 'endpoints'));
    const { NOT_CHECKED, BLOCKED } = CheckEndpointResponse_CheckResult;
    return create(CheckEndpointResponseSchema, {
      uriAllowed: allowed,
      dns: allowed ? NOT_CHECKED : BLOCKED,
      tls: NOT_CHECKED,
      consumer: NOT_CHECKED,
    });
  },

  async testEndpoint(request, ctx) {
    const id = idOf(request.name, 'endpoints');
    return mutate(ctx, async () => {
      // The test event's ID, then its row: one indexed read more, so the three methods that make a delivery answer alike.
      const eventID = await testEndpoint(ctx.env, ownerOf(ctx), id, request.requestId);
      return create(TestEndpointResponseSchema, { delivery: toDelivery(await getDelivery(ctx.env, eventID)) });
    });
  },
};

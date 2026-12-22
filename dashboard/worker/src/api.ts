import type { OpsApp } from './api-types.ts';
/**
 * The owner API (proto/dashboard/ui/v1): one handler per rpc of DashboardUiService, served by the shared transcoder
 * (proto/ts/http-transcoder.ts) from src/http.ts after authentication. No business logic: every call is one RPC to
 * HomeState (or none, for the registry, one to Personal MCP for the assistant's two pages, assistant-records.ts, and
 * the trace store's for 请求追踪, requests.ts),
 * and the Worker never decodes a view of HomeState's. HomeState builds and serializes each
 * view once; a handler answers its bytes as PreEncoded with the view's ETag, or 304 when the request's If-None-Match
 * names it (Workers Free gives this handler 10 ms of CPU). The mutations' answers are small messages the transcoder
 * writes with the wire profile.
 *
 * Errors are RpcErrors with a reason of dashboard.ui.v1.ErrorReason, common.errors.v1.CommonReason or (BackupService)
 * common.backup.v1.ErrorReason; REASONS gives
 * each its google.rpc.Code and its copy. Only a failed call to HomeState is UNAVAILABLE (`callHome`), or
 * RESTORE_RUNNING while HomeState refuses calls during a restore; anything else a handler throws is a bug, answered
 * INTERNAL by the transcoder.
 */
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import {
  AppRecordSchema,
  BackupOverviewSchema,
  ClearOpsIncidentResponseSchema,
  DecideOpsItemResponseSchema,
  FinishPasskeyRegistrationResponseSchema,
  ListOpsItemsResponseSchema,
  OpsInboxSchema,
  OpsItemSchema,
  OverrideGuardResponseSchema,
  PasskeyPurposeSchema,
  PasskeyStatusSchema,
  PlatformOpsKeySchema,
  RemovePasskeyResponseSchema,
  RequestWebsiteSyncResponseSchema,
  RunCanaryResponseSchema,
  SetOpsSwitchResponseSchema,
  StartPasskeyAssertionResponseSchema,
  StartPasskeyRegistrationResponseSchema,
  UndoOpsChangeResponseSchema,
  VerifyPasskeyAssertionResponseSchema,
  type DashboardUiService,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type { ErrorReason } from '@ziyixi/proto/dashboard/ui/v1/errors_pb';
import type { AgreementsView, SchedulesView } from '@ziyixi/proto/dashboard/ui/v1/assistant_view_wire';
import type { RequestCounts, RequestWork } from '@ziyixi/proto/dashboard/ui/v1/requests_wire';
import { AttentionItemSchema } from '@ziyixi/proto/dashboard/ui/v1/attention_pb';
import { QuotaPlan, QuotaPlanSchema, QuotaResource, QuotaResourceSchema } from '@ziyixi/proto/dashboard/ui/v1/usage_pb';
import { PreEncoded, type ServiceHandlers, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { GuardLevel, GuardLevelSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { DescMessage, MessageShape } from '@ziyixi/proto/protobuf';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { fromWire, toWire, wireEnum } from '@ziyixi/proto/wire-json';
import { RESTORE_REFUSALS } from '@ziyixi/backup-kit';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { HISTORY_DAYS_DEFAULT, type ViewId } from './api-types.ts';
import { readAgreements, readSchedules } from './assistant-records.ts';
import { buildSha, requestNow } from './config.ts';
import type { Env } from './env.ts';
import { readCounts, readRequests, readWork, type StoreAnswer } from './requests.ts';
import { registryBody } from './registry-view.ts';
import { homeCatalog, joinPrivateCatalog } from './private-catalog.ts';
import { fnv1a } from './views.ts';
import type { PasskeyRefusal, PasskeyStatusView, ProofRefusal } from './passkeys.ts';
import type { HomeAnswer } from './ops-home.ts';
import { RESTORE_RUNNING } from './restore.ts';
import {
  HOME_OBJECT,
  type AttentionMutationOutcome,
  type FinishRegistrationOutcome,
  type GuardOverrideOutcome,
  type HomeState,
  type PlatformOpsKeyView,
  type RemovePasskeyOutcome,
  type RestoreBackupOutcome,
  type RotatePlatformOpsKeyOutcome,
  type StartAssertionOutcome,
  type StartCanaryOutcome,
  type StartRegistrationOutcome,
  type SwitchQuotaPlanOutcome,
  type UsageWindowOutcome,
  type VerifyAssertionOutcome,
  type WebsiteSyncOutcome,
} from './state.ts';
import { ALL_LINES, FIRST_LINE, isQuotaLine, type QuotaLine, type WindowQuota } from './usage-history.ts';
import { parseTimestamp } from './time.ts';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { BackupOverview, ListRequestsResponse } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { RequestSelectorSchema, type RequestSelector } from '@ziyixi/proto/traces/query/v2/traces_query_service_pb';
import { JobOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/job_overview_pb';
import type { JobOverview } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import { ReleasesViewSchema } from '@ziyixi/proto/dashboard/ui/v1/releases_view_pb';
import type { ReleasesView } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { etagMatches, type ViewBody } from './view-body.ts';

/** What every handler gets: the login has passed, and for a mutation Origin and CSRF (src/http.ts). */
export type ApiContext = OwnerCall<Env>;

/** An ErrorInfo reason the dashboard answers: its own (dashboard.ui.v1.ErrorReason) or one every API shares. */
export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof CommonReason | keyof typeof BackupReason,
  'UNSPECIFIED'
>;

/**
 * Each reason's code (errors.proto lists the same), its developer message and its user-facing copy (the
 * LocalizedMessage). Exhaustive: a new ErrorReason fails the typecheck until it is mapped here.
 */
export const REASONS: Readonly<Record<Reason, { readonly code: Code; readonly message: string; readonly zh: string }>> =
  {
    UNAUTHORIZED: {
      code: Code.UNAUTHENTICATED,
      message: 'no valid Cloudflare Access login for the owner',
      zh: '未登录或凭据无效',
    },
    ACCESS_NOT_CONFIGURED: {
      code: Code.UNAVAILABLE,
      message: 'the Access settings are incomplete',
      zh: 'Cloudflare Access 配置不完整',
    },
    NOT_CONFIGURED: { code: Code.UNAVAILABLE, message: 'a required secret is missing', zh: '服务缺少必需的密钥配置' },
    CSRF_FAILED: {
      code: Code.PERMISSION_DENIED,
      message: 'the CSRF token or Origin is not valid',
      zh: '页面安全令牌已失效，请刷新后重试',
    },
    REFRESH_REQUIRED: {
      code: Code.FAILED_PRECONDITION,
      message: 'refresh the page to select one app',
      zh: '请刷新页面并选择要操作的服务',
    },
    BAD_REQUEST: { code: Code.INVALID_ARGUMENT, message: 'the request is not valid', zh: '请求格式不正确' },
    NOT_FOUND: { code: Code.NOT_FOUND, message: 'no such resource', zh: '找不到该资源' },
    METHOD_NOT_ALLOWED: {
      code: Code.UNIMPLEMENTED,
      message: 'this method is not allowed on this path',
      zh: '不支持该请求方法',
    },
    UNAVAILABLE: {
      code: Code.UNAVAILABLE,
      message: 'the service is unavailable; repeat the request',
      zh: '依赖服务暂时不可用，请稍后再试',
    },
    INTERNAL: { code: Code.INTERNAL, message: 'internal error', zh: '服务出错了，请稍后刷新页面' },
    CANARY_ACTIVE: { code: Code.ABORTED, message: 'a canary run is in progress', zh: '已有金丝雀运行正在进行' },
    CANARY_DISABLED: {
      code: Code.FAILED_PRECONDITION,
      message: 'the canary is switched off',
      zh: '金丝雀已关闭（DASHBOARD_CANARY_ENABLED=false）',
    },
    CANARY_LIMIT: {
      code: Code.RESOURCE_EXHAUSTED,
      message: "today's manual canary runs are used",
      zh: '今天的手动金丝雀次数已用完',
    },
    ATTENTION_CHANGED: {
      code: Code.ABORTED,
      message: 'the reminder occurrence or disposition changed; refresh before repeating',
      zh: '提醒或关闭状态已变化，请刷新后重新确认',
    },
    RESTORE_RUNNING: {
      code: Code.FAILED_PRECONDITION,
      message: 'a restore from a backup is unfinished; repeat after it is done',
      zh: '正在从备份恢复，完成后再试',
    },
    STORE_NOT_EMPTY: {
      code: Code.FAILED_PRECONDITION,
      message: 'a restore only fills an empty HomeState',
      zh: '只能恢复到没有数据的 Home 存储',
    },
    BACKUP_NOT_FOUND: {
      code: Code.NOT_FOUND,
      message: 'no complete backup by that name, or no backup bucket',
      zh: '找不到这份完整备份',
    },
    BACKUP_UNSUPPORTED: {
      code: Code.FAILED_PRECONDITION,
      message: 'this release cannot restore that backup',
      zh: '当前版本无法恢复这份备份',
    },
    PASSKEY_REGISTRATION_CLOSED: {
      code: Code.FAILED_PRECONDITION,
      message: 'no passkey registration window is open',
      zh: '通行密钥登记窗口未开启',
    },
    PASSKEY_LIMIT: {
      code: Code.FAILED_PRECONDITION,
      message: 'the most passkeys Home keeps are registered',
      zh: '通行密钥已达上限，请先移除一个',
    },
    PASSKEY_EXISTS: {
      code: Code.ALREADY_EXISTS,
      message: "this authenticator's passkey is already registered",
      zh: '这个设备的通行密钥已登记',
    },
    NO_PASSKEYS: { code: Code.FAILED_PRECONDITION, message: 'no passkey is registered', zh: '还没有登记通行密钥' },
    PASSKEY_REFUSED: {
      code: Code.PERMISSION_DENIED,
      message: "the authenticator's answer was refused",
      zh: '通行密钥验证未通过，请重新验证',
    },
    PASSKEY_REQUIRED: {
      code: Code.PERMISSION_DENIED,
      message: 'this action needs a passkey proof for exactly it',
      zh: '这个操作需要先用通行密钥验证',
    },
    PASSKEY_PRECONDITION: {
      code: Code.FAILED_PRECONDITION,
      message: 'this passkey action cannot be done now',
      zh: '这个通行密钥操作现在做不了，什么也没有改变',
    },
    OPS_REFUSED: {
      code: Code.FAILED_PRECONDITION,
      message: "the incident inbox's guardrails refused it",
      zh: '运维护栏拒绝了这个操作，什么也没有改变',
    },
    USAGE_WINDOW_LIMIT: {
      code: Code.FAILED_PRECONDITION,
      message: 'eight usage windows are open or to come',
      zh: '已有 8 个未结束的用量窗口，请先结束一个',
    },
  };

export function dashboardError(
  reason: Reason,
  headers: Readonly<Record<string, string>> = {},
  metadata: Readonly<Record<string, string>> = {},
): RpcError {
  const { code, message } = REASONS[reason];
  // UNIMPLEMENTED is 501 in AIP-193's table; a known path with another method is 405 (as the transcoder answers it).
  return new RpcError(code, reason, message, {
    headers,
    metadata,
    ...(reason === 'METHOD_NOT_ALLOWED' ? { httpStatus: 405 } : {}),
  });
}

/**
 * The passkeys' refusals (passkeys.ts) as reasons. PASSKEY_REFUSED (a ceremony's answer), PASSKEY_REQUIRED (a missing
 * or unusable proof) and PASSKEY_PRECONDITION (the last passkey, a purpose that cannot act now) also carry the closed
 * code as ErrorInfo metadata `code`.
 */
const PASSKEY_REASONS: Readonly<Record<PasskeyRefusal | ProofRefusal, Reason>> = {
  input_too_large: 'PASSKEY_REFUSED',
  malformed: 'PASSKEY_REFUSED',
  client_data_type: 'PASSKEY_REFUSED',
  origin_mismatch: 'PASSKEY_REFUSED',
  cross_origin: 'PASSKEY_REFUSED',
  rp_id_mismatch: 'PASSKEY_REFUSED',
  user_not_present: 'PASSKEY_REFUSED',
  user_not_verified: 'PASSKEY_REFUSED',
  attestation_unsupported: 'PASSKEY_REFUSED',
  key_unsupported: 'PASSKEY_REFUSED',
  credential_mismatch: 'PASSKEY_REFUSED',
  signature_invalid: 'PASSKEY_REFUSED',
  counter_regression: 'PASSKEY_REFUSED',
  passkey_unknown: 'PASSKEY_REFUSED',
  challenge_unknown: 'PASSKEY_REFUSED',
  challenge_expired: 'PASSKEY_REFUSED',
  challenge_used: 'PASSKEY_REFUSED',
  not_configured: 'NOT_CONFIGURED',
  registration_closed: 'PASSKEY_REGISTRATION_CLOSED',
  passkey_limit: 'PASSKEY_LIMIT',
  passkey_exists: 'PASSKEY_EXISTS',
  no_passkeys: 'NO_PASSKEYS',
  purpose_invalid: 'BAD_REQUEST',
  label_invalid: 'BAD_REQUEST',
  passkey_required: 'PASSKEY_REQUIRED',
  last_passkey: 'PASSKEY_PRECONDITION',
  purpose_closed: 'PASSKEY_PRECONDITION',
  proof_unknown: 'PASSKEY_REQUIRED',
  proof_expired: 'PASSKEY_REQUIRED',
  proof_used: 'PASSKEY_REQUIRED',
  purpose_mismatch: 'PASSKEY_REQUIRED',
};

const CODED: ReadonlySet<Reason> = new Set<Reason>(['PASSKEY_REFUSED', 'PASSKEY_REQUIRED', 'PASSKEY_PRECONDITION']);

export function passkeyError(code: PasskeyRefusal | ProofRefusal): RpcError {
  const reason = PASSKEY_REASONS[code];
  return dashboardError(reason, {}, CODED.has(reason) ? { code } : {});
}

const PASSKEY_STATUS = 'passkeyStatus';
const OPS_INBOX = 'opsInbox';

/**
 * A refusal of the inbox's pages (ops-home.ts) as a reason: a passkey proof's (or its absence) PASSKEY_REQUIRED, an
 * unknown item or app NOT_FOUND, a malformed request BAD_REQUEST, any other of the guardrails' OPS_REFUSED; the closed code
 * rides in ErrorInfo's metadata `code`.
 */
export function opsError(refusal: { readonly code: string; readonly proof: boolean }): RpcError {
  if (refusal.code === 'item_not_found' || refusal.code === 'not_found') return dashboardError('NOT_FOUND');
  if (refusal.code === 'invalid_input') return dashboardError('BAD_REQUEST');
  return dashboardError(refusal.proof ? 'PASSKEY_REQUIRED' : 'OPS_REFUSED', {}, { code: refusal.code });
}

/** An inbox page's answer as the method's output, or its refusal thrown. */
function opsAnswer<D extends DescMessage>(schema: D, result: HomeAnswer<unknown>): MessageShape<D> {
  if (!result.ok) throw opsError(result);
  return ownAnswer(schema, result.value);
}

/** A mutation of the inbox's pages needs its request_id (the guardrails keep each one's first answer). */
function requiredRequestId(requestId: string): string {
  if (requestId === '') throw dashboardError('BAD_REQUEST');
  return requestId;
}

export function isReason(value: string): value is Reason {
  return Object.hasOwn(REASONS, value);
}

/** The canaries of the registry (RunCanary's `canaries/{canary}`): only the mail flow's. */
export const CANARY_NAMES: readonly string[] = ['canaries/mail-todofy'];

const GUARD_LEVELS = wireEnum(GuardLevelSchema, GuardLevel);
const QUOTA_PLANS = wireEnum(QuotaPlanSchema, QuotaPlan);
const QUOTA_RESOURCES = wireEnum(QuotaResourceSchema, QuotaResource);
const USAGE_HISTORY = 'usageHistory';

/** A request's quota line (a QuotaResource the history keeps), `fallback` when absent; BAD_REQUEST for a storage row. */
function quotaLineOf<F extends QuotaLine | typeof ALL_LINES>(
  quota: QuotaResource | undefined,
  fallback: F,
): QuotaLine | F {
  if (quota === undefined) return fallback;
  const name = QUOTA_RESOURCES.name(quota);
  if (name === null || !isQuotaLine(name)) throw dashboardError('BAD_REQUEST');
  return name;
}

/** A usage window write's answer, or its refusal thrown. */
function usageWindowAnswer(result: UsageWindowOutcome): PreEncoded {
  if (result.ok) return new PreEncoded(result.body);
  switch (result.code) {
    case 'window_limit':
      throw dashboardError('USAGE_WINDOW_LIMIT');
    case 'window_not_found':
      throw dashboardError('NOT_FOUND');
    case 'invalid_window':
    case 'request_id_reused':
      throw dashboardError('BAD_REQUEST');
  }
}

function home(env: Env): DurableObjectStub<HomeState> {
  return env.HOME.get(env.HOME.idFromName(HOME_OBJECT));
}

/**
 * Any failure of the Durable Object call is UNAVAILABLE (the UI may repeat it, with the same request_id), but HomeState's
 * refusal while a restore is unfinished (restore.ts), which is RESTORE_RUNNING.
 */
async function callHome<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw dashboardError(
      error instanceof Error && error.message === RESTORE_RUNNING ? 'RESTORE_RUNNING' : 'UNAVAILABLE',
    );
  }
}

/** A view as HomeState serialized it: its bytes and ETag, or 304 for a GET whose If-None-Match names the ETag. */
async function viewAnswer(ctx: ApiContext, view: ViewId, refresh: boolean): Promise<PreEncoded> {
  const ifNoneMatch = refresh ? null : ctx.request.headers.get('if-none-match');
  const result = await callHome(
    () => home(ctx.env).view(view, refresh, ifNoneMatch, requestNow(ctx.env)) as unknown as Promise<ViewBody>,
  );
  return new PreEncoded(result.body, { etag: result.etag });
}

/**
 * HomeState's own answer as the method's output message, read as the UI reads it: anything the IDL refuses (a wrong
 * type, a value rule, an unknown field or enum name) is a bug, thrown as such (INTERNAL), never sent.
 */
function ownAnswer<D extends DescMessage>(schema: D, wire: unknown): MessageShape<D> {
  const read = fromWire(schema, wire);
  if (read.unrecognized.length > 0)
    throw new TypeError(`${schema.typeName}: HomeState wrote fields the IDL does not have`);
  return read.message;
}

/** The request_id of a mutation (the transcoder checked and lower-cased it), or null without one. */
function requestIdOf(requestId: string): string | null {
  return requestId === '' ? null : requestId;
}

/** The requests of one page of 请求追踪 (dashboard_ui_service.proto ListRequestsRequest.page_size). */
const REQUESTS_PAGE = 50;
const MAX_REQUESTS_PAGE = 200;

/** What the page 请求追踪 narrows itself to, as the trace store takes it. */
const selectorOf = (selector: RequestSelector | undefined) =>
  selector === undefined ? {} : { selector: toWire(RequestSelectorSchema, selector) };

/** What the trace store answered, or its refusal; anything else is that it did not answer. */
function storeAnswer<T>(read: StoreAnswer<T>): T {
  if (read.ok) return read.value;
  if (read.code === 'not_found') throw dashboardError('NOT_FOUND');
  throw dashboardError(read.code === 'invalid_input' ? 'BAD_REQUEST' : 'UNAVAILABLE');
}

export const handlers: ServiceHandlers<ShapeOf<typeof DashboardUiService>, ApiContext> = {
  getRegistry(_request, ctx) {
    // Static per build: answered by the Worker from the string it serialized once, never by HomeState.
    const build = buildSha(ctx.env);
    const attached = joinPrivateCatalog(ctx.env);
    const catalog = homeCatalog(attached);
    const serialized = registryBody(build, catalog.registry);
    const etag = attached ? `"${build}:${fnv1a(serialized)}"` : `"${build}"`;
    const body = etagMatches(ctx.request.headers.get('if-none-match'), etag) ? null : serialized;
    return Promise.resolve(new PreEncoded(body, { etag }));
  },
  getHomeView: (_request, ctx) => viewAnswer(ctx, 'home', false),
  refreshHomeView: (_request, ctx) => viewAnswer(ctx, 'home', true),
  getFlowsView: (_request, ctx) => viewAnswer(ctx, 'flows', false),
  getCloudflareView: (_request, ctx) => viewAnswer(ctx, 'cloudflare', false),
  refreshCloudflareView: (_request, ctx) => viewAnswer(ctx, 'cloudflare', true),
  getOpsView: (_request, ctx) => viewAnswer(ctx, 'ops', false),

  async requestWebsiteSync(request, ctx) {
    if (request.name !== 'websiteSync') throw dashboardError('NOT_FOUND');
    const result = await callHome(
      () =>
        home(ctx.env).requestWebsiteSync(
          request.requestId,
          requestNow(ctx.env),
        ) as unknown as Promise<WebsiteSyncOutcome>,
    );
    if (!result.ok) throw dashboardError('BAD_REQUEST');
    return ownAnswer(RequestWebsiteSyncResponseSchema, { request: result.request });
  },

  async dismissAttention(request, ctx) {
    const result = await callHome(
      () =>
        home(ctx.env).dismissAttention(
          request.name,
          request.etag,
          request.requestId,
          requestNow(ctx.env),
        ) as unknown as Promise<AttentionMutationOutcome>,
    );
    if (!result.ok) throw dashboardError(result.code === 'attention_changed' ? 'ATTENTION_CHANGED' : 'BAD_REQUEST');
    return ownAnswer(AttentionItemSchema, result.item);
  },
  async restoreAttention(request, ctx) {
    const result = await callHome(
      () =>
        home(ctx.env).restoreAttention(
          request.name,
          request.etag,
          request.requestId,
          requestNow(ctx.env),
        ) as unknown as Promise<AttentionMutationOutcome>,
    );
    if (!result.ok) throw dashboardError(result.code === 'attention_changed' ? 'ATTENTION_CHANGED' : 'BAD_REQUEST');
    return ownAnswer(AttentionItemSchema, result.item);
  },

  async overrideGuard(request, ctx) {
    // The strict read refused a level outside the enum; non_null refused the zero value.
    const level = GUARD_LEVELS.name(request.level);
    if (level === null) throw dashboardError('BAD_REQUEST');
    if (!request.app) throw dashboardError('REFRESH_REQUIRED');
    const result = await callHome(
      () =>
        home(ctx.env).setGuardOverride(
          request.app as OpsApp,
          level,
          requestNow(ctx.env),
          requestIdOf(request.requestId),
          request.proof ?? '',
        ) as unknown as Promise<GuardOverrideOutcome>,
    );
    if (!result.ok) {
      if (result.code === 'guard_unavailable') throw dashboardError('UNAVAILABLE');
      throw result.code === 'request_id_reused' ? dashboardError('BAD_REQUEST') : passkeyError(result.code);
    }
    return ownAnswer(OverrideGuardResponseSchema, { guard: result.guard });
  },

  async switchQuotaPlan(request, ctx) {
    if (request.name !== 'cloudflareView') throw dashboardError('NOT_FOUND');
    const plan = QUOTA_PLANS.name(request.plan);
    if (plan === null) throw dashboardError('BAD_REQUEST');
    const anchorDay = request.billingAnchorDay ?? null;
    const result = await callHome(
      () =>
        home(ctx.env).switchQuotaPlan(
          plan,
          requestNow(ctx.env),
          requestIdOf(request.requestId),
          anchorDay,
          request.proof ?? '',
        ) as unknown as Promise<SwitchQuotaPlanOutcome>,
    );
    if (!result.ok)
      throw result.code === 'request_id_reused' ? dashboardError('BAD_REQUEST') : passkeyError(result.code);
    return new PreEncoded(result.body, { etag: result.etag });
  },

  async getBackupOverview(request, ctx) {
    if (request.name !== 'backupOverview') throw dashboardError('NOT_FOUND');
    const overview = await callHome(
      () => home(ctx.env).backupOverview(requestNow(ctx.env)) as unknown as Promise<BackupOverview>,
    );
    return ownAnswer(BackupOverviewSchema, overview);
  },

  async getJobOverview(request, ctx) {
    if (request.name !== 'jobOverview') throw dashboardError('NOT_FOUND');
    const overview = await callHome(
      () => home(ctx.env).jobOverview(requestNow(ctx.env)) as unknown as Promise<JobOverview>,
    );
    return ownAnswer(JobOverviewSchema, overview);
  },

  async getReleasesView(request, ctx) {
    if (request.name !== 'releasesView') throw dashboardError('NOT_FOUND');
    const view = await callHome(
      () => home(ctx.env).releasesView(requestNow(ctx.env)) as unknown as Promise<ReleasesView>,
    );
    return ownAnswer(ReleasesViewSchema, view);
  },

  // Both are long lists, sent as HomeState serialized them (as the views are); the runtime tests hold them to the IDL.
  async getReleaseHistory(request, ctx) {
    if (request.name !== 'releaseHistory') throw dashboardError('NOT_FOUND');
    return new PreEncoded(await callHome(() => home(ctx.env).releaseHistory(requestNow(ctx.env))));
  },

  async getSystemOverview(request, ctx) {
    if (request.name !== 'systemOverview') throw dashboardError('NOT_FOUND');
    return new PreEncoded(await callHome(() => home(ctx.env).systemOverview(requestNow(ctx.env))));
  },

  async getSchedulesView(request, ctx) {
    if (request.name !== 'schedulesView') throw dashboardError('NOT_FOUND');
    const read = await readSchedules(ctx.env);
    if (!read.ok) throw dashboardError('UNAVAILABLE');
    const view: SchedulesView = { name: request.name, registry: read.value };
    return new PreEncoded(JSON.stringify(view));
  },

  async getAgreementsView(request, ctx) {
    if (request.name !== 'agreementsView') throw dashboardError('NOT_FOUND');
    const read = await readAgreements(ctx.env);
    if (!read.ok) throw dashboardError('UNAVAILABLE');
    const view: AgreementsView = { name: request.name, records: read.value };
    return new PreEncoded(JSON.stringify(view));
  },

  async getRequestCounts(request, ctx) {
    if (request.name !== 'requestCounts') throw dashboardError('NOT_FOUND');
    const counts = storeAnswer(await readCounts(ctx.env, selectorOf(request.selector)));
    const view: RequestCounts = { name: request.name, counts };
    return new PreEncoded(JSON.stringify(view));
  },

  async listRequests(request, ctx) {
    if (request.pageSize < 0) throw dashboardError('BAD_REQUEST');
    const asked = {
      ...selectorOf(request.selector),
      page_size: Math.min(request.pageSize || REQUESTS_PAGE, MAX_REQUESTS_PAGE),
      page_token: request.pageToken,
    };
    const page: ListRequestsResponse = storeAnswer(await readRequests(ctx.env, asked));
    return new PreEncoded(JSON.stringify(page));
  },

  async getRequestWork(request, ctx) {
    const asked = {
      trace_id: request.name.slice('requestWorks/'.length),
      ...(request.startTime === undefined
        ? {}
        : { start_time: new Date(timestampMs(request.startTime)).toISOString() }),
    };
    const view: RequestWork = { name: request.name, work: storeAnswer(await readWork(ctx.env, asked)) };
    return new PreEncoded(JSON.stringify(view));
  },

  async getPlatformOpsKey(request, ctx) {
    if (request.name !== 'platformOpsKey') throw dashboardError('NOT_FOUND');
    const key = await callHome(
      () => home(ctx.env).platformOpsKey(requestNow(ctx.env)) as unknown as Promise<PlatformOpsKeyView>,
    );
    return ownAnswer(PlatformOpsKeySchema, key);
  },

  /** Only Home takes it, with a proof of the owner's passkey for replacing exactly the stored key. */
  async rotatePlatformOpsKey(request, ctx) {
    if (request.name !== 'platformOpsKey') throw dashboardError('NOT_FOUND');
    const requestId = requiredRequestId(request.requestId);
    const result = await callHome(
      () =>
        home(ctx.env).rotatePlatformOpsKey(
          request.proof,
          requestId,
          requestNow(ctx.env),
        ) as unknown as Promise<RotatePlatformOpsKeyOutcome>,
    );
    if (!result.ok)
      throw result.code === 'request_id_reused' ? dashboardError('BAD_REQUEST') : passkeyError(result.code);
    return ownAnswer(PlatformOpsKeySchema, result.key);
  },

  async getPasskeyStatus(request, ctx) {
    if (request.name !== PASSKEY_STATUS) throw dashboardError('NOT_FOUND');
    const status = await callHome(
      () => home(ctx.env).passkeyStatus(requestNow(ctx.env)) as unknown as Promise<PasskeyStatusView>,
    );
    return ownAnswer(PasskeyStatusSchema, status);
  },

  async startPasskeyRegistration(request, ctx) {
    if (request.name !== PASSKEY_STATUS) throw dashboardError('NOT_FOUND');
    const result = await callHome(
      () =>
        home(ctx.env).startPasskeyRegistration(
          request.proof ?? '',
          requestNow(ctx.env),
        ) as unknown as Promise<StartRegistrationOutcome>,
    );
    if (!result.ok) throw passkeyError(result.code);
    return ownAnswer(StartPasskeyRegistrationResponseSchema, { options: result.options });
  },

  async finishPasskeyRegistration(request, ctx) {
    if (request.name !== PASSKEY_STATUS) throw dashboardError('NOT_FOUND');
    const input = {
      credential_id: request.credentialId,
      client_data_json: request.clientDataJson,
      attestation_object: request.attestationObject,
      label: request.label,
    };
    const result = await callHome(
      () =>
        home(ctx.env).finishPasskeyRegistration(
          input,
          requestNow(ctx.env),
        ) as unknown as Promise<FinishRegistrationOutcome>,
    );
    if (!result.ok) throw passkeyError(result.code);
    return ownAnswer(FinishPasskeyRegistrationResponseSchema, { passkey: result.passkey });
  },

  async startPasskeyAssertion(request, ctx) {
    if (request.name !== PASSKEY_STATUS) throw dashboardError('NOT_FOUND');
    // The strict read held the purpose to its kind's fields; HomeState checks their formats (passkeys.ts purposeKey).
    if (request.purpose === undefined) throw dashboardError('BAD_REQUEST');
    const purpose = toWire(PasskeyPurposeSchema, request.purpose);
    const result = await callHome(
      () =>
        home(ctx.env).startPasskeyAssertion(purpose, requestNow(ctx.env)) as unknown as Promise<StartAssertionOutcome>,
    );
    if (!result.ok) throw passkeyError(result.code);
    return ownAnswer(StartPasskeyAssertionResponseSchema, { options: result.options });
  },

  async verifyPasskeyAssertion(request, ctx) {
    if (request.name !== PASSKEY_STATUS) throw dashboardError('NOT_FOUND');
    const input = {
      credential_id: request.credentialId,
      client_data_json: request.clientDataJson,
      authenticator_data: request.authenticatorData,
      signature: request.signature,
      user_handle: request.userHandle,
    };
    const result = await callHome(
      () =>
        home(ctx.env).verifyPasskeyAssertion(input, requestNow(ctx.env)) as unknown as Promise<VerifyAssertionOutcome>,
    );
    if (!result.ok) throw passkeyError(result.code);
    return ownAnswer(VerifyPasskeyAssertionResponseSchema, { proof: result.proof });
  },

  async removePasskey(request, ctx) {
    const result = await callHome(
      () =>
        home(ctx.env).removePasskey(
          request.name,
          request.proof,
          requestNow(ctx.env),
        ) as unknown as Promise<RemovePasskeyOutcome>,
    );
    if (!result.ok) throw result.code === 'passkey_unknown' ? dashboardError('NOT_FOUND') : passkeyError(result.code);
    return ownAnswer(RemovePasskeyResponseSchema, { passkey_status: result.status });
  },

  async getOpsInbox(request, ctx) {
    if (request.name !== OPS_INBOX) throw dashboardError('NOT_FOUND');
    const inbox = await callHome(() => home(ctx.env).opsInbox(requestNow(ctx.env)));
    return ownAnswer(OpsInboxSchema, inbox);
  },

  async listOpsItems(request, ctx) {
    const only = { state: request.state, domain: request.domain };
    const result = await callHome(
      () => home(ctx.env).opsItems(only, request.pageSize, request.pageToken) as Promise<HomeAnswer<unknown>>,
    );
    return opsAnswer(ListOpsItemsResponseSchema, result);
  },

  async getOpsItem(request, ctx) {
    const result = await callHome(
      () => home(ctx.env).opsItem(request.name, requestNow(ctx.env)) as Promise<HomeAnswer<unknown>>,
    );
    return opsAnswer(OpsItemSchema, result);
  },

  async getAppRecord(request, ctx) {
    const result = await callHome(
      () => home(ctx.env).appRecord(request.name, requestNow(ctx.env)) as Promise<HomeAnswer<unknown>>,
    );
    return opsAnswer(AppRecordSchema, result);
  },

  async decideOpsItem(request, ctx) {
    const input = {
      name: request.name,
      etag: request.etag,
      kind: request.kind,
      request_id: requiredRequestId(request.requestId),
      ...(request.planId === undefined ? {} : { plan_id: request.planId }),
      ...(request.fingerprint === undefined ? {} : { fingerprint: request.fingerprint }),
      ...(request.proof === undefined ? {} : { proof: request.proof }),
      ...(request.until === undefined ? {} : { until: request.until }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
    };
    const result = await callHome(
      () => home(ctx.env).decideOpsItem(input, requestNow(ctx.env)) as Promise<HomeAnswer<unknown>>,
    );
    return opsAnswer(DecideOpsItemResponseSchema, result);
  },

  async setOpsSwitch(request, ctx) {
    const requestId = requiredRequestId(request.requestId);
    const result = await callHome(
      () =>
        home(ctx.env).setOpsSwitch(
          request.name,
          request.value,
          request.proof,
          requestId,
          requestNow(ctx.env),
        ) as Promise<HomeAnswer<unknown>>,
    );
    return opsAnswer(SetOpsSwitchResponseSchema, result);
  },

  async undoOpsChange(request, ctx) {
    const requestId = requiredRequestId(request.requestId);
    const result = await callHome(
      () =>
        home(ctx.env).undoOpsChange(request.name, request.proof, requestId, requestNow(ctx.env)) as Promise<
          HomeAnswer<unknown>
        >,
    );
    return opsAnswer(UndoOpsChangeResponseSchema, result);
  },

  async clearOpsIncident(request, ctx) {
    const requestId = requiredRequestId(request.requestId);
    const result = await callHome(
      () =>
        home(ctx.env).clearOpsIncident(request.name, request.proof, requestId, requestNow(ctx.env)) as Promise<
          HomeAnswer<unknown>
        >,
    );
    return opsAnswer(ClearOpsIncidentResponseSchema, result);
  },

  async getUsageHistory(request, ctx) {
    if (request.name !== USAGE_HISTORY) throw dashboardError('NOT_FOUND');
    const line = quotaLineOf(request.quota, FIRST_LINE);
    const days = request.days === 0 ? HISTORY_DAYS_DEFAULT : request.days;
    const body = await callHome(() => home(ctx.env).usageHistoryView(line, days, requestNow(ctx.env)));
    return new PreEncoded(body);
  },

  async addUsageWindow(request, ctx) {
    if (request.name !== USAGE_HISTORY) throw dashboardError('NOT_FOUND');
    const requestId = requiredRequestId(request.requestId);
    const quota: WindowQuota = quotaLineOf(request.quota, ALL_LINES);
    const startsAt = parseTimestamp(request.startsAt);
    const endsAt = parseTimestamp(request.endsAt);
    if (startsAt === null || endsAt === null) throw dashboardError('BAD_REQUEST');
    const ask = { quota, starts_at: startsAt, ends_at: endsAt, extra: request.expectedExtra ?? null };
    return usageWindowAnswer(
      await callHome(
        () => home(ctx.env).addUsageWindow(ask, requestId, requestNow(ctx.env)) as Promise<UsageWindowOutcome>,
      ),
    );
  },

  async endUsageWindow(request, ctx) {
    const requestId = requiredRequestId(request.requestId);
    return usageWindowAnswer(
      await callHome(
        () => home(ctx.env).endUsageWindow(request.name, requestId, requestNow(ctx.env)) as Promise<UsageWindowOutcome>,
      ),
    );
  },

  async runCanary(request, ctx) {
    if (!CANARY_NAMES.includes(request.name)) throw dashboardError('NOT_FOUND');
    const result = await callHome(
      () =>
        home(ctx.env).startCanary(
          requestNow(ctx.env),
          requestIdOf(request.requestId),
        ) as unknown as Promise<StartCanaryOutcome>,
    );
    if (result.ok) return ownAnswer(RunCanaryResponseSchema, { run: result.run });
    switch (result.code) {
      case 'canary_disabled':
        throw dashboardError('CANARY_DISABLED');
      case 'canary_active':
        throw dashboardError('CANARY_ACTIVE');
      case 'canary_limit':
        throw dashboardError('CANARY_LIMIT');
      case 'request_id_reused':
        throw dashboardError('BAD_REQUEST');
    }
  },
};

/**
 * BackupService (common.backup.v1): HomeState's own backup and the restore of one into it, beside DashboardUiService on
 * the same host and gates (http.ts). Its refusals are the kit's (@ziyixi/backup-kit RESTORE_REFUSALS) with Home's copy.
 */
export const backupHandlers: ServiceHandlers<ShapeOf<typeof BackupService>, ApiContext> = {
  async getBackupStatus(request, ctx) {
    if (request.name !== 'backupStatus') throw dashboardError('NOT_FOUND');
    const status = await callHome(
      () => home(ctx.env).backupStatus(requestNow(ctx.env)) as unknown as Promise<BackupStatus>,
    );
    return ownAnswer(BackupStatusSchema, status);
  },

  async restoreBackup(request, ctx) {
    if (request.name !== 'backupStatus') throw dashboardError('NOT_FOUND');
    const result = await callHome(
      () => home(ctx.env).restoreBackup(request.backup) as unknown as Promise<RestoreBackupOutcome>,
    );
    if (!result.ok) throw dashboardError(RESTORE_REFUSALS[result.code].reason);
    return ownAnswer(BackupStatusSchema, result.status);
  },
};

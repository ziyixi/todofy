/**
 * The owner API client (proto/dashboard/ui/v1, docs/design-v2.md §5): DashboardUiService, and Home's own backup through
 * common.backup.v1's BackupService, through the shared typed client (proto/ts/http-client.ts), built from the same
 * descriptors the Worker's transcoders route with. Same-origin only: every request goes to /api/v1/* with the Access
 * cookie; nothing else leaves the page.
 *
 * This file adds the transport and turns each answer into the wire JSON the pages render:
 *
 * - mutations (every POST, the refreshes included) carry JSON and X-CSRF-Token: 1 directly;
 * - the views are `no-store`, so the transport keeps each view's last body and ETag itself: a repeat GET sends
 *   If-None-Match and a 304 returns the kept body; a refresh's answer replaces the kept view;
 * - the client reads every answer leniently (proto/README.md, HTTP APIs) and this file writes it back as the
 *   generated wire type (`toWire`), the JSON HomeState serialized, which the pages read;
 * - every failure becomes an ApiError with the copy the owner reads: the server's LocalizedMessage, else
 *   API_ERRORS, keyed by the ErrorInfo reason in lower case (`canary_active`).
 */
import { keeping } from '@ziyixi/offline-shell/quick';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { AgreementsViewSchema, SchedulesViewSchema } from '@ziyixi/proto/dashboard/ui/v1/assistant_view_pb';
import type { AgreementsView, SchedulesView } from '@ziyixi/proto/dashboard/ui/v1/assistant_view_wire';
import { AttentionItemSchema } from '@ziyixi/proto/dashboard/ui/v1/attention_pb';
import { CloudflareViewSchema } from '@ziyixi/proto/dashboard/ui/v1/cloudflare_view_pb';
import {
  AddUsageWindowRequestSchema,
  AddUsageWindowResponseSchema,
  AppRecordSchema,
  BackupOverviewSchema,
  ClearOpsIncidentResponseSchema,
  DashboardUiService,
  DecideOpsItemRequestSchema,
  DecideOpsItemResponseSchema,
  EndUsageWindowResponseSchema,
  FinishPasskeyRegistrationResponseSchema,
  GetRequestCountsRequestSchema,
  GetRequestWorkRequestSchema,
  GetUsageHistoryRequestSchema,
  ListOpsItemsResponseSchema,
  ListRequestsRequestSchema,
  ListRequestsResponseSchema,
  OpsInboxSchema,
  OpsItemSchema,
  OverrideGuardResponseSchema,
  PasskeyStatusSchema,
  PlatformOpsKeySchema,
  RemovePasskeyResponseSchema,
  RequestWebsiteSyncResponseSchema,
  RunCanaryResponseSchema,
  SetOpsSwitchResponseSchema,
  StartPasskeyAssertionRequestSchema,
  StartPasskeyAssertionResponseSchema,
  StartPasskeyRegistrationResponseSchema,
  UndoOpsChangeResponseSchema,
  UsageHistorySchema,
  VerifyPasskeyAssertionResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type {
  AddUsageWindowResponse,
  AppRecord,
  BackupOverview,
  ClearOpsIncidentResponse,
  DecideOpsItemRequest,
  DecideOpsItemResponse,
  EndUsageWindowResponse,
  FinishPasskeyRegistrationResponse,
  ListOpsItemsResponse,
  ListRequestsResponse,
  OpsInbox,
  OpsItem,
  PasskeyPurpose,
  PasskeyStatus,
  RemovePasskeyResponse,
  SetOpsSwitchResponse,
  StartPasskeyAssertionResponse,
  StartPasskeyRegistrationResponse,
  UndoOpsChangeResponse,
  UsageHistory,
  VerifyPasskeyAssertionResponse,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { Domain } from '@ziyixi/proto/dashboard/ui/v1/registry_wire';
import type { ErrorReason } from '@ziyixi/proto/dashboard/ui/v1/errors_pb';
import { FlowsViewSchema } from '@ziyixi/proto/dashboard/ui/v1/flows_view_pb';
import { JobOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/job_overview_pb';
import type { JobOverview } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import { ReleaseHistorySchema } from '@ziyixi/proto/dashboard/ui/v1/release_history_pb';
import type { ReleaseHistory } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import { ReleasesViewSchema } from '@ziyixi/proto/dashboard/ui/v1/releases_view_pb';
import type { ReleasesView } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { RequestCountsSchema, RequestWorkSchema } from '@ziyixi/proto/dashboard/ui/v1/requests_pb';
import type { RequestCounts, RequestWork } from '@ziyixi/proto/dashboard/ui/v1/requests_wire';
import type { RequestSelector } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { SystemOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/system_overview_pb';
import type { SystemOverview } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import { HomeViewSchema } from '@ziyixi/proto/dashboard/ui/v1/home_view_pb';
import { OpsViewSchema } from '@ziyixi/proto/dashboard/ui/v1/ops_view_pb';
import { RegistrySchema } from '@ziyixi/proto/dashboard/ui/v1/registry_pb';
import { QuotaPlan as QuotaPlanValue } from '@ziyixi/proto/dashboard/ui/v1/usage_pb';
import {
  createHttpClient,
  HttpEncodeError,
  HttpResponseError,
  RpcStatusError,
  type HttpCall,
} from '@ziyixi/proto/http-client';
import { GuardLevel as GuardLevelValue } from '@ziyixi/proto/ops/v1/ops_pb';
import type { DescMessage, MessageShape } from '@ziyixi/proto/protobuf';
import { fromWire, toWire, WireJsonError, type WireOf } from '@ziyixi/proto/wire-json';
import type {
  CloudflareView,
  AttentionItem,
  FlowsView,
  GuardLevel,
  HomeView,
  OpsView,
  QuotaPlan,
  OverrideGuardResponse,
  PlatformOpsKey,
  QuotaResource,
  Registry,
  RunCanaryResponse,
  RequestWebsiteSyncResponse,
} from '../../../worker/src/api-types.ts';
import { API_ERRORS } from '../lib/labels';

export const CSRF_HEADER = 'X-CSRF-Token';

/** An ErrorInfo reason the dashboard answers (dashboard.ui.v1's own, a CommonReason or BackupService's), in lower case. */
export type ApiErrorCode = Lowercase<
  Exclude<keyof typeof ErrorReason | keyof typeof CommonReason | keyof typeof BackupReason, 'UNSPECIFIED'>
>;
/** Codes the browser produces itself when no google.rpc.Status is available. */
export type ClientErrorCode = 'network_error' | 'bad_response';

export class ApiError extends Error {
  readonly status: number;
  /** The reason in lower case; a reason this build does not know stays as sent (lower-cased). */
  readonly code: ApiErrorCode | ClientErrorCode | (string & {});
  readonly requestId: string | null;
  /** ErrorInfo's metadata `code`: the closed code of a passkey's or the guardrails' refusal; null without one. */
  readonly detail: string | null;

  constructor(
    status: number,
    code: ApiErrorCode | ClientErrorCode | (string & {}),
    message: string,
    requestId: string | null = null,
    detail: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.detail = detail;
  }
}

/** Shown when fetch itself fails: no network, or Access redirected an expired session (redirect: 'error'). */
export const NETWORK_MESSAGE = '无法连接个人控制台，或登录已过期，请刷新页面';

function unreadable(status: number): ApiError {
  return new ApiError(status, 'bad_response', `服务返回了无法识别的响应（HTTP ${status}）`);
}

function isKnownCode(code: string): code is ApiErrorCode {
  return Object.hasOwn(API_ERRORS, code);
}

/** Any failure of a call as an ApiError. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof RpcStatusError) {
    const { status } = error;
    if (status.reason === undefined) return unreadable(status.httpStatus);
    const code = status.reason.toLowerCase();
    const message =
      status.localizedMessage?.message || (isKnownCode(code) ? API_ERRORS[code] : `请求失败（${status.reason}）`);
    return new ApiError(status.httpStatus, code, message, status.requestId ?? null, status.metadata['code'] ?? null);
  }
  // Nothing was sent: the same input fails the same way, so it is a 400, never a network failure to retry.
  if (error instanceof HttpEncodeError) return new ApiError(400, 'bad_request', API_ERRORS.bad_request);
  if (error instanceof HttpResponseError) return unreadable(error.httpStatus);
  // An answer this build cannot write as its wire type (a value of a newer Worker): the page is out of date.
  if (error instanceof WireJsonError) return new ApiError(200, 'bad_response', '个人控制台已更新，请刷新页面');
  return unreadable(0);
}

async function fetchSameOrigin(url: string, init: RequestInit): Promise<Response> {
  try {
    // redirect: 'error' so an expired Access session surfaces as an error, not as the login page's HTML.
    return await fetch(url, { ...init, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  } catch {
    throw new ApiError(0, 'network_error', NETWORK_MESSAGE);
  }
}

/**
 * The last body and ETag of each view (the answers are `no-store`, so the browser cache never revalidates them),
 * keyed by the view's GET path: a refresh's answer (`<view>:refresh`) replaces its view's.
 */
const viewCache = new Map<string, { etag: string; text: string }>();

function viewKey(url: string): string {
  return url.replace(/:refresh$/, '');
}

/** A 200 answer with the kept body, for a 304 (the client reads the body like any answer). */
function keptAnswer(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

/** Conditional GETs reuse the kept view; JSON mutations carry X-CSRF-Token: 1 directly. */
async function send(call: HttpCall): Promise<Response> {
  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(call.httpMethod);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (mutation || call.body !== undefined) headers['Content-Type'] = 'application/json';
  const kept = call.httpMethod === 'GET' ? viewCache.get(call.url) : undefined;
  if (kept !== undefined) headers['If-None-Match'] = kept.etag;
  if (mutation) headers[CSRF_HEADER] = '1';
  const response = await fetchSameOrigin(call.url, {
    method: call.httpMethod,
    headers,
    ...(call.body === undefined ? {} : { body: call.body }),
  });
  if (response.status === 304 && kept !== undefined) return keptAnswer(kept.text);
  const etag = response.headers.get('ETag');
  if (response.ok && etag !== null) {
    const text = await response.text();
    viewCache.set(viewKey(call.url), { etag, text });
    return keptAnswer(text);
  }
  return response;
}

/** States and counts, which the page opens with as it showed them last. Items, agreements and requests are always asked. */
const FIRST_SCREEN =
  /\/(?:registry|(?:home|ops|cloudflare|flows|releases)View|(?:system|backup)Overview|backupStatus|releaseHistory|usageHistory)$/;
const keptSend = keeping(send, { only: [FIRST_SCREEN] });
const client = createHttpClient(DashboardUiService, keptSend);
const backupClient = createHttpClient(BackupService, keptSend);

/** Runs a call and writes its answer as the wire JSON the pages render; every failure is an ApiError. */
async function wire<D extends DescMessage>(schema: D, run: () => Promise<MessageShape<D>>): Promise<WireOf<D>> {
  try {
    // lenient: a newer Worker's values this build reads as unknown are written as the profile allows.
    return toWire(schema, await run(), { lenient: true });
  } catch (error) {
    throw toApiError(error);
  }
}

const GUARD_LEVELS: Readonly<Record<GuardLevel, GuardLevelValue>> = {
  normal: GuardLevelValue.NORMAL,
  shed: GuardLevelValue.SHED,
};
const QUOTA_PLANS: Readonly<Record<QuotaPlan, QuotaPlanValue>> = {
  free: QuotaPlanValue.FREE,
  paid: QuotaPlanValue.PAID,
};

/** A request_id (AIP-155) for one user action: a repeat of the same request is answered with the first answer. */
export function newRequestId(): string {
  return crypto.randomUUID();
}

/** The state a list of the inbox's items is narrowed to; null: every open one. */
export type ItemState = NonNullable<OpsItem['state']>;
/** Which items a list shows: in one state (null: every open one), of one group's apps (null: every group's). */
export interface ItemsShown {
  readonly state: ItemState | null;
  readonly domain: DomainId | null;
}
/** One of the owner's groups of apps (GetRegistry `domains`). */
export type DomainId = Domain['id'];

/** DecideOpsItem's fields but the item's name and the request id. */
export type Decision = Omit<DecideOpsItemRequest, 'name' | 'request_id'>;

/** A window of expected usage the owner registers (AddUsageWindow): a line or every line (null), from–to, the extra expected. */
export interface UsageWindowAsk {
  readonly quota: QuotaResource | null;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly expected_extra: number | null;
}

/** The fields of VerifyPasskeyAssertion, in base64url (lib/passkey.ts getPasskey). */
export interface AssertionFields {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly authenticator_data: string;
  readonly signature: string;
  readonly user_handle: string;
}

/** DashboardUiService for the pages (docs/design-v2.md §5). The registry is fetched once per page load. */
export const api = {
  registry: (): Promise<Registry> => wire(RegistrySchema, () => client.getRegistry({ name: 'registry' })),
  home: (): Promise<HomeView> => wire(HomeViewSchema, () => client.getHomeView({ name: 'homeView' })),
  flows: (): Promise<FlowsView> => wire(FlowsViewSchema, () => client.getFlowsView({ name: 'flowsView' })),
  cloudflare: (): Promise<CloudflareView> =>
    wire(CloudflareViewSchema, () => client.getCloudflareView({ name: 'cloudflareView' })),
  ops: (): Promise<OpsView> => wire(OpsViewSchema, () => client.getOpsView({ name: 'opsView' })),
  /** Polls the due app statuses and probes (each scope at most once a minute), then answers the home view. */
  refreshHome: (): Promise<HomeView> => wire(HomeViewSchema, () => client.refreshHomeView({ name: 'homeView' })),
  /** Reads the GraphQL usage again (at most once a minute), then answers the Cloudflare view. */
  refreshCloudflare: (): Promise<CloudflareView> =>
    wire(CloudflareViewSchema, () => client.refreshCloudflareView({ name: 'cloudflareView' })),
  /** Switches the active Cloudflare billing plan and returns the updated Cloudflare view. */
  /** The active quota plan, with a passkey proof for exactly that plan (purpose `quota_plan`). */
  switchQuotaPlan: (plan: QuotaPlan, proof: string, requestId: string = newRequestId()): Promise<CloudflareView> =>
    wire(CloudflareViewSchema, () =>
      client.switchQuotaPlan({ name: 'cloudflareView', plan: QUOTA_PLANS[plan], requestId, proof }),
    ),
  startCanary: (canaryId: string, requestId: string = newRequestId()): Promise<RunCanaryResponse> =>
    wire(RunCanaryResponseSchema, () => client.runCanary({ name: `canaries/${canaryId}`, requestId })),
  /** An app's guard override; `normal` with a passkey proof for exactly that app (purpose `guard_clear`). */
  setGuard: (
    level: GuardLevel,
    app: string,
    proof?: string,
    requestId: string = newRequestId(),
  ): Promise<OverrideGuardResponse> =>
    wire(OverrideGuardResponseSchema, () =>
      client.overrideGuard({
        name: 'guard',
        level: GUARD_LEVELS[level],
        requestId,
        app,
        ...(proof === undefined ? {} : { proof }),
      }),
    ),
  requestWebsiteSync: (requestId: string): Promise<RequestWebsiteSyncResponse> =>
    wire(RequestWebsiteSyncResponseSchema, () => client.requestWebsiteSync({ name: 'websiteSync', requestId })),
  dismissAttention: (name: string, etag: string, requestId: string): Promise<AttentionItem> =>
    wire(AttentionItemSchema, () => client.dismissAttention({ name, etag, requestId })),
  restoreAttention: (name: string, etag: string, requestId: string): Promise<AttentionItem> =>
    wire(AttentionItemSchema, () => client.restoreAttention({ name, etag, requestId })),
  /** The public key Home signs VPS operations with (the first read makes the key). */
  platformOpsKey: (): Promise<PlatformOpsKey> =>
    wire(PlatformOpsKeySchema, () => client.getPlatformOpsKey({ name: 'platformOpsKey' })),
  /** A new key in place of the current one, with a passkey proof for replacing exactly that key. */
  rotatePlatformOpsKey: (proof: string, requestId: string = newRequestId()): Promise<PlatformOpsKey> =>
    wire(PlatformOpsKeySchema, () => client.rotatePlatformOpsKey({ name: 'platformOpsKey', proof, requestId })),

  // The incident inbox's pages (docs/design.md "Home's pages").
  opsInbox: (): Promise<OpsInbox> => wire(OpsInboxSchema, () => client.getOpsInbox({ name: 'opsInbox' })),
  opsItems: ({ state, domain }: ItemsShown, pageToken = ''): Promise<ListOpsItemsResponse> =>
    wire(ListOpsItemsResponseSchema, () =>
      client.listOpsItems({
        pageSize: 50,
        pageToken,
        ...(state === null ? {} : { state }),
        ...(domain === null ? {} : { domain }),
      }),
    ),
  opsItem: (id: string): Promise<OpsItem> => wire(OpsItemSchema, () => client.getOpsItem({ name: `opsItems/${id}` })),
  /** One owner decision; an approval carries its passkey proof. */
  decideOpsItem: (id: string, decision: Decision, requestId: string = newRequestId()): Promise<DecideOpsItemResponse> =>
    wire(DecideOpsItemResponseSchema, () =>
      client.decideOpsItem(
        fromWire(
          DecideOpsItemRequestSchema,
          { ...decision, name: `opsItems/${id}`, request_id: requestId },
          { strict: true },
        ).message,
      ),
    ),
  setOpsSwitch: (
    setting: string,
    value: string,
    proof?: string,
    requestId: string = newRequestId(),
  ): Promise<SetOpsSwitchResponse> =>
    wire(SetOpsSwitchResponseSchema, () =>
      client.setOpsSwitch({
        name: `opsSwitches/${setting}`,
        value,
        requestId,
        ...(proof === undefined ? {} : { proof }),
      }),
    ),
  /** Undoes a change in effect, with a passkey proof for exactly it (purpose `undo`). */
  undoOpsChange: (name: string, proof?: string, requestId: string = newRequestId()): Promise<UndoOpsChangeResponse> =>
    wire(UndoOpsChangeResponseSchema, () =>
      client.undoOpsChange({ name, requestId, ...(proof === undefined ? {} : { proof }) }),
    ),
  clearOpsIncident: (
    name: string,
    proof: string,
    requestId: string = newRequestId(),
  ): Promise<ClearOpsIncidentResponse> =>
    wire(ClearOpsIncidentResponseSchema, () => client.clearOpsIncident({ name, proof, requestId })),

  // An app's page (docs/design.md "Home's pages"): its operations with their latest runs, and its items.
  appRecord: (entry: string): Promise<AppRecord> =>
    wire(AppRecordSchema, () => client.getAppRecord({ name: `appRecords/${entry}` })),
  /** HomeState's own daily backup (dashboard/docs/backup.md): 备份 and Home's own page show it. */
  backupStatus: (): Promise<BackupStatus> =>
    wire(BackupStatusSchema, () => backupClient.getBackupStatus({ name: 'backupStatus' })),
  /** Every backup Home can see, each with its second copy and newest verification (dashboard/docs/backup.md). */
  backupOverview: (): Promise<BackupOverview> =>
    wire(BackupOverviewSchema, () => client.getBackupOverview({ name: 'backupOverview' })),
  /** Every scheduled job the applications declare, each with its record (docs/jobs.md). */
  jobOverview: (): Promise<JobOverview> =>
    wire(JobOverviewSchema, () => client.getJobOverview({ name: 'jobOverview' })),
  /** What production runs next to what main asks for (docs/design.md "Releases"): 发布 shows it. */
  releasesView: (): Promise<ReleasesView> =>
    wire(ReleasesViewSchema, () => client.getReleasesView({ name: 'releasesView' })),
  releaseHistory: (): Promise<ReleaseHistory> =>
    wire(ReleaseHistorySchema, () => client.getReleaseHistory({ name: 'releaseHistory' })),
  systemOverview: (): Promise<SystemOverview> =>
    wire(SystemOverviewSchema, () => client.getSystemOverview({ name: 'systemOverview' })),

  // What the assistant keeps in Personal MCP (docs/design.md §6.1): its scheduled tasks, and the owner's agreements.
  schedulesView: (): Promise<SchedulesView> =>
    wire(SchedulesViewSchema, () => client.getSchedulesView({ name: 'schedulesView' })),
  agreementsView: (): Promise<AgreementsView> =>
    wire(AgreementsViewSchema, () => client.getAgreementsView({ name: 'agreementsView' })),

  // What the services ran, as the trace store keeps it (docs/design.md "Requests").
  requestCounts: (selector: RequestSelector): Promise<RequestCounts> =>
    wire(RequestCountsSchema, () => {
      const asked = { name: 'requestCounts', selector };
      return client.getRequestCounts(fromWire(GetRequestCountsRequestSchema, asked, { strict: true }).message);
    }),
  requests: (selector: RequestSelector, size: number, token: string): Promise<ListRequestsResponse> =>
    wire(ListRequestsResponseSchema, () => {
      const asked = { selector, page_size: size, page_token: token };
      return client.listRequests(fromWire(ListRequestsRequestSchema, asked, { strict: true }).message);
    }),
  requestWork: (trace: string, start: string): Promise<RequestWork> =>
    wire(RequestWorkSchema, () => {
      const asked = { name: `requestWorks/${trace}`, start_time: start };
      return client.getRequestWork(fromWire(GetRequestWorkRequestSchema, asked, { strict: true }).message);
    }),

  // The usage history (docs/design.md §20).
  usageHistory: (quota: QuotaResource, days: number): Promise<UsageHistory> =>
    wire(UsageHistorySchema, () =>
      client.getUsageHistory(
        fromWire(GetUsageHistoryRequestSchema, { name: 'usageHistory', quota, days }, { strict: true }).message,
      ),
    ),
  addUsageWindow: (ask: UsageWindowAsk, requestId: string = newRequestId()): Promise<AddUsageWindowResponse> =>
    wire(AddUsageWindowResponseSchema, () =>
      client.addUsageWindow(
        fromWire(
          AddUsageWindowRequestSchema,
          {
            name: 'usageHistory',
            starts_at: ask.starts_at,
            ends_at: ask.ends_at,
            request_id: requestId,
            ...(ask.quota === null ? {} : { quota: ask.quota }),
            ...(ask.expected_extra === null ? {} : { expected_extra: ask.expected_extra }),
          },
          { strict: true },
        ).message,
      ),
    ),
  endUsageWindow: (name: string, requestId: string = newRequestId()): Promise<EndUsageWindowResponse> =>
    wire(EndUsageWindowResponseSchema, () => client.endUsageWindow({ name, requestId })),

  // The owner's passkeys (docs/design.md "Passkeys"); the ceremonies take no request id.
  passkeyStatus: (): Promise<PasskeyStatus> =>
    wire(PasskeyStatusSchema, () => client.getPasskeyStatus({ name: 'passkeyStatus' })),
  /** Once a passkey is registered, with a proof of one (purpose `register_passkey`). */
  startPasskeyRegistration: (proof?: string): Promise<StartPasskeyRegistrationResponse> =>
    wire(StartPasskeyRegistrationResponseSchema, () =>
      client.startPasskeyRegistration({ name: 'passkeyStatus', ...(proof === undefined ? {} : { proof }) }),
    ),
  finishPasskeyRegistration: (
    fields: { credential_id: string; client_data_json: string; attestation_object: string },
    label: string,
  ): Promise<FinishPasskeyRegistrationResponse> =>
    wire(FinishPasskeyRegistrationResponseSchema, () =>
      client.finishPasskeyRegistration({
        name: 'passkeyStatus',
        credentialId: fields.credential_id,
        clientDataJson: fields.client_data_json,
        attestationObject: fields.attestation_object,
        label,
      }),
    ),
  startPasskeyAssertion: (purpose: PasskeyPurpose): Promise<StartPasskeyAssertionResponse> =>
    wire(StartPasskeyAssertionResponseSchema, () =>
      client.startPasskeyAssertion(
        fromWire(StartPasskeyAssertionRequestSchema, { name: 'passkeyStatus', purpose }, { strict: true }).message,
      ),
    ),
  verifyPasskeyAssertion: (fields: AssertionFields): Promise<VerifyPasskeyAssertionResponse> =>
    wire(VerifyPasskeyAssertionResponseSchema, () =>
      client.verifyPasskeyAssertion({
        name: 'passkeyStatus',
        credentialId: fields.credential_id,
        clientDataJson: fields.client_data_json,
        authenticatorData: fields.authenticator_data,
        signature: fields.signature,
        userHandle: fields.user_handle,
      }),
    ),
  removePasskey: (name: string, proof = ''): Promise<RemovePasskeyResponse> =>
    wire(RemovePasskeyResponseSchema, () => client.removePasskey({ name, proof })),
};

/** Test hook: forget the views and their ETags. */
export function resetViewCacheForTests(): void {
  viewCache.clear();
}

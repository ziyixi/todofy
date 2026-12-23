/**
 * The owner API todofy.ui.v1 (proto/todofy/ui/v1) inside TodofyCore.
 */
import { AiError } from '@ziyixi/ai-kit';
import { create, type DescMessage, type Message } from '@ziyixi/proto/protobuf';
import { LegacyTextSchema, MailEventSchema, type MailEvent } from '@ziyixi/proto/todofy/ui/v1/mail_event_pb';
import { LatestReportsSchema } from '@ziyixi/proto/todofy/ui/v1/reports_pb';
import { ServiceStatusSchema } from '@ziyixi/proto/todofy/ui/v1/status_pb';
import {
  GetLatestReportsRequestSchema,
  GetLegacyTextRequestSchema,
  GetMailEventRequestSchema,
  GetModelSettingsRequestSchema,
  GetModelSettingsResponseSchema,
  GetServiceStatusRequestSchema,
  ListMailEventsRequestSchema,
  ListMailEventsResponseSchema,
  ListMetricDaysRequestSchema,
  ListMetricDaysResponseSchema,
  ModelSettingsSchema,
  RecomputeReportRequestSchema,
  RecomputeReportResponseSchema,
  ReconcileMailEventRequestSchema,
  SummarizeMailEventsRequestSchema,
  SummarizeMailEventsResponseSchema,
  UpdateModelSettingsRequestSchema,
  type GetLatestReportsRequest,
  type GetLegacyTextRequest,
  type GetMailEventRequest,
  type GetServiceStatusRequest,
  type ListMailEventsRequest,
  type ListMetricDaysRequest,
  type RecomputeReportRequest,
  type ReconcileMailEventRequest,
  type SummarizeMailEventsRequest,
  type UpdateModelSettingsRequest,
} from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { TimeZoneError } from '@ziyixi/proto/time-zone';
import { WireJsonError } from '@ziyixi/proto/wire-json';
import { ApiError } from '../core/api-errors.ts';
import * as ui from '../core/owner-ui.ts';
import { Reason, UiError, type EventDetailDict } from '../core/owner-ui.ts';
import { MAX_TOP_N } from '../core/report-schema.ts';
import { flag, reportDefaultTop, type Env } from '../env.ts';
import * as api from './api.ts';
import * as metrics from './metrics.ts';
import { catalogModelSettings, updateModelSettings } from './model-settings.ts';
import * as reports from './reports.ts';
import { errorName, nowS } from './util.ts';

export const MAX_OWNER_CHARS = 254;
const EVENTS_DEFAULT = 50;
const EVENTS_MAX = 100;

const REASONS: Readonly<Record<string, Reason>> = {
  [ApiError.NOT_FOUND]: Reason.NOT_FOUND,
  [ApiError.VERSION_CONFLICT]: Reason.ETAG_MISMATCH,
  [ApiError.ACTION_NOT_ALLOWED]: Reason.ACTION_NOT_ALLOWED,
  [ApiError.ACTION_REQUEST_CONFLICT]: Reason.BAD_REQUEST,
  [ApiError.RATE_LIMITED]: Reason.RATE_LIMITED,
  [ApiError.MAINTENANCE]: Reason.MAINTENANCE,
  [ApiError.INVALID_REQUEST]: Reason.BAD_REQUEST,
};

export type UiAnswer =
  | { readonly ok: string; readonly next_cursor: string | null }
  | { readonly error: string; readonly detail: string | null; readonly retry_after: number | null };

export interface OwnerUiCoordinator extends api.ApiCoordinatorView {
  eventDetail(eventId: string): Promise<EventDetailDict | null>;
  applyReconcile(input: {
    readonly owner: string;
    readonly eventId: string;
    readonly action: string;
    readonly version: number;
    readonly actionRequestId: string;
    readonly taskId: string | null;
  }): Promise<ApiError | null>;
  recomputeOutcome(
    owner: string,
    actionRequestId: string,
    kind: string,
    topN: number,
  ): Promise<readonly [number, unknown]>;
}

interface UiCall {
  readonly env: Env;
  readonly coordinator: OwnerUiCoordinator;
  readonly owner: string;
  readonly request: Message;
  readonly cursor: string | null;
}

interface UiResult {
  readonly message: Message;
  readonly nextCursor?: string | null;
}

function checkSingleton(name: string, expected: string): void {
  if (name !== expected) throw new UiError(Reason.BAD_REQUEST);
}

async function fetchDetail(coordinator: OwnerUiCoordinator, eventId: string, full = true): Promise<MailEvent> {
  const detail = await coordinator.eventDetail(eventId);
  if (detail === null) throw new UiError(Reason.NOT_FOUND);
  return ui.mailEvent(detail, full);
}

async function handleListMailEvents(call: UiCall): Promise<UiResult> {
  const request = call.request as ListMailEventsRequest;
  const size = ui.pageSize(request.pageSize, EVENTS_DEFAULT, EVENTS_MAX);
  ui.checkListView(request.view);
  const [items, following] = await api.eventPage(call.env, {
    ...ui.eventFilter(request.filter),
    after: ui.eventCursor(call.cursor),
    limit: size,
  });
  const cursor = following === null ? null : { at: following[0], id: following[1] };
  return {
    message: create(ListMailEventsResponseSchema, {
      mailEvents: items.map((item) => ui.mailEvent(item, false)),
    }),
    nextCursor: ui.cursorText(cursor),
  };
}

async function handleSummarizeMailEvents(call: UiCall): Promise<UiResult> {
  const request = call.request as SummarizeMailEventsRequest;
  try {
    const hours = ui.hoursAsked(request);
    if (hours !== null) return { message: ui.mailEventHours(await api.eventHours(call.env, hours)) };
    const { start, days } = await api.eventDays(call.env, request.timeZone || 'UTC');
    return { message: ui.mailEventDays(start, days) };
  } catch (error) {
    if (error instanceof TimeZoneError) throw new UiError(Reason.BAD_REQUEST);
    throw error;
  }
}

async function handleGetMailEvent(call: UiCall): Promise<UiResult> {
  const request = call.request as GetMailEventRequest;
  return {
    message: await fetchDetail(call.coordinator, ui.eventId(request.name), ui.isFullView(request.view)),
  };
}

async function handleReconcileMailEvent(call: UiCall): Promise<UiResult> {
  const request = call.request as ReconcileMailEventRequest;
  const eventId = ui.eventId(request.name);
  const action = ui.reconcileActionName(request.action);
  if (action === null || !request.requestId) throw new UiError(Reason.BAD_REQUEST);
  const taskId = ui.reconcileTaskId(request.action, request.taskId);
  let version: number;
  try {
    version = ui.etagVersion(request.etag);
  } catch (error) {
    if (error instanceof UiError) {
      error.detail = await fetchDetail(call.coordinator, eventId);
    }
    throw error;
  }
  const refused = await call.coordinator.applyReconcile({
    owner: call.owner,
    eventId,
    action,
    version,
    actionRequestId: request.requestId,
    taskId,
  });
  if (refused === ApiError.VERSION_CONFLICT || refused === ApiError.ACTION_NOT_ALLOWED) {
    throw new UiError(REASONS[refused] ?? Reason.BAD_REQUEST, await fetchDetail(call.coordinator, eventId));
  }
  if (refused !== null) throw new UiError(REASONS[refused] ?? Reason.BAD_REQUEST);
  return { message: await fetchDetail(call.coordinator, eventId) };
}

async function handleGetLatestReports(call: UiCall): Promise<UiResult> {
  const request = call.request as GetLatestReportsRequest;
  checkSingleton(request.name, 'latestReports');
  const stored = await reports.latestReports(call.env.DB);
  const summary = stored.summary === null ? null : ui.summaryReportMessage(stored.summary);
  const recommendations = stored.recommendations.map((document) => ui.recommendationReportMessage(document));
  if ((stored.summary !== null && summary === null) || recommendations.includes(null)) {
    console.log('{"owner_ui": "report_unreadable"}');
  }
  return {
    message: create(LatestReportsSchema, {
      name: 'latestReports',
      ...(summary === null ? {} : { summary }),
      recommendations: recommendations.filter((item): item is NonNullable<typeof item> => item !== null),
    }),
  };
}

async function handleRecomputeReport(call: UiCall): Promise<UiResult> {
  const request = call.request as RecomputeReportRequest;
  checkSingleton(request.name, 'latestReports');
  const kind = ui.reportKindName(request.kind);
  if (!request.requestId || request.topN < 0 || request.topN > MAX_TOP_N) throw new UiError(Reason.BAD_REQUEST);
  if (kind === reports.SUMMARY && request.topN !== 0) throw new UiError(Reason.BAD_REQUEST);
  const topN = kind === reports.SUMMARY ? 0 : request.topN || reportDefaultTop(call.env);
  const [status, result] = await call.coordinator.recomputeOutcome(call.owner, request.requestId, kind, topN);
  if (status !== 200) {
    const code = result as ApiError;
    const retryAfter = reports.reportError(status, code, nowS()).retryAfter;
    throw new UiError(REASONS[code] ?? Reason.UNAVAILABLE, null, retryAfter);
  }
  if (kind === reports.SUMMARY) {
    const summary = ui.summaryReportMessage(result);
    return { message: create(RecomputeReportResponseSchema, summary === null ? {} : { summary }) };
  }
  const recommendation = ui.recommendationReportMessage(result);
  return { message: create(RecomputeReportResponseSchema, recommendation === null ? {} : { recommendation }) };
}

async function handleListMetricDays(call: UiCall): Promise<UiResult> {
  const request = call.request as ListMetricDaysRequest;
  const size = ui.pageSize(request.pageSize, metrics.DEFAULT_API_DAYS, metrics.MAX_API_DAYS);
  const [days, before] = await metrics.dayPage(call.env.DB, size, ui.dayCursor(call.cursor), nowS());
  return {
    message: create(ListMetricDaysResponseSchema, {
      metricDays: days.map((day) => ui.metricDay(day)),
    }),
    nextCursor: ui.cursorText(before === null ? null : { day: before }),
  };
}

async function handleGetLegacyText(call: UiCall): Promise<UiResult> {
  const request = call.request as GetLegacyTextRequest;
  const key = ui.legacyKey(request.name);
  const text = await api.legacyTextData(call.env, key);
  if (text === null) throw new UiError(Reason.NOT_FOUND);
  return { message: ui.legacyText(key, text) };
}

async function handleGetServiceStatus(call: UiCall): Promise<UiResult> {
  const request = call.request as GetServiceStatusRequest;
  checkSingleton(request.name, 'serviceStatus');
  return { message: ui.serviceStatus(await api.overviewData(call.env, call.coordinator)) };
}

async function handleGetModels(call: UiCall): Promise<UiResult> {
  return { message: await catalogModelSettings(call.env) };
}

async function handleUpdateModels(call: UiCall): Promise<UiResult> {
  return { message: await updateModelSettings(call.env, call.owner, call.request as UpdateModelSettingsRequest) };
}

interface UiMethodEntry {
  readonly input: DescMessage;
  readonly output: DescMessage;
  readonly writes: boolean;
  readonly run: (call: UiCall) => Promise<UiResult>;
}

const METHODS: Readonly<Record<string, UiMethodEntry>> = {
  GetModelSettings: {
    input: GetModelSettingsRequestSchema,
    output: GetModelSettingsResponseSchema,
    writes: false,
    run: handleGetModels,
  },
  UpdateModelSettings: {
    input: UpdateModelSettingsRequestSchema,
    output: ModelSettingsSchema,
    writes: true,
    run: handleUpdateModels,
  },
  GetServiceStatus: {
    input: GetServiceStatusRequestSchema,
    output: ServiceStatusSchema,
    writes: false,
    run: handleGetServiceStatus,
  },
  ListMailEvents: {
    input: ListMailEventsRequestSchema,
    output: ListMailEventsResponseSchema,
    writes: false,
    run: handleListMailEvents,
  },
  SummarizeMailEvents: {
    input: SummarizeMailEventsRequestSchema,
    output: SummarizeMailEventsResponseSchema,
    writes: false,
    run: handleSummarizeMailEvents,
  },
  GetMailEvent: {
    input: GetMailEventRequestSchema,
    output: MailEventSchema,
    writes: false,
    run: handleGetMailEvent,
  },
  ReconcileMailEvent: {
    input: ReconcileMailEventRequestSchema,
    output: MailEventSchema,
    writes: true,
    run: handleReconcileMailEvent,
  },
  GetLatestReports: {
    input: GetLatestReportsRequestSchema,
    output: LatestReportsSchema,
    writes: false,
    run: handleGetLatestReports,
  },
  RecomputeReport: {
    input: RecomputeReportRequestSchema,
    output: RecomputeReportResponseSchema,
    writes: true,
    run: handleRecomputeReport,
  },
  ListMetricDays: {
    input: ListMetricDaysRequestSchema,
    output: ListMetricDaysResponseSchema,
    writes: false,
    run: handleListMetricDays,
  },
  GetLegacyText: {
    input: GetLegacyTextRequestSchema,
    output: LegacyTextSchema,
    writes: false,
    run: handleGetLegacyText,
  },
};

function refusal(error: UiError): UiAnswer {
  const detail = error.detail === null ? null : ui.answer(MailEventSchema, error.detail);
  return { error: error.reason, detail, retry_after: error.retryAfter };
}

function isBugError(error: unknown): boolean {
  return (
    error instanceof WireJsonError ||
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  );
}

export async function handleOwnerUi(input: {
  readonly env: Env;
  readonly coordinator: OwnerUiCoordinator;
  readonly owner: string;
  readonly method: string;
  readonly requestJson: string;
  readonly cursorJson: string | null;
}): Promise<UiAnswer> {
  const { env, coordinator, owner, method, requestJson, cursorJson } = input;
  try {
    if (!owner.includes('@') || owner.length > MAX_OWNER_CHARS) throw new UiError(Reason.UNAUTHORIZED);
    const entry = METHODS[method];
    if (entry === undefined) throw new UiError(Reason.NOT_FOUND);
    const request = ui.readRequest(entry.input, requestJson) as Message;
    if (entry.writes && flag(env, 'MAINTENANCE_MODE')) throw new UiError(Reason.MAINTENANCE);
    if (entry.writes && coordinator.backup.holdsLedger()) throw new UiError(Reason.UNAVAILABLE);
    if (!(await coordinator.backup.serves())) throw new UiError(Reason.UNAVAILABLE, null, 30);
    const result = await entry.run({ env, coordinator, owner, request, cursor: cursorJson });
    return { ok: ui.answer(entry.output, result.message), next_cursor: result.nextCursor ?? null };
  } catch (error) {
    if (error instanceof UiError) return refusal(error);
    if (error instanceof AiError)
      return refusal(new UiError(error.kind === 'configuration' ? Reason.NOT_CONFIGURED : Reason.UNAVAILABLE));
    if (isBugError(error)) {
      const rpc = Object.hasOwn(METHODS, method) ? method : null;
      console.log(JSON.stringify({ owner_ui: 'internal', rpc, error: errorName(error) }));
      return { error: Reason.INTERNAL, detail: null, retry_after: null };
    }
    return refusal(new UiError(Reason.UNAVAILABLE));
  }
}

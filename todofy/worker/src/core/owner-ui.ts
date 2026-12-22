/**
 * todofy.ui.v1 (proto/todofy/ui/v1) in todofy-core: the owner API's messages, built from the ledger's rows.
 */
import { FilterError, instantOf, parseFilter, restrictionsBy, type Restriction } from '@ziyixi/proto/field-filter';
import { create, type DescMessage, type MessageShape } from '@ziyixi/proto/protobuf';
import { timestampFromDate, timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import {
  RecommendationReportSchema,
  SummaryReportSchema,
  type RecommendationReport,
  type SummaryReport,
} from '@ziyixi/proto/todofy/report/v1/report_pb';
import {
  MailEventDaySchema,
  MailEventHourSchema,
  MetricDaySchema,
  type MetricDay,
} from '@ziyixi/proto/todofy/ui/v1/history_pb';
import {
  EventErrorCode,
  EventErrorCodeSchema,
  LegacyTextSchema,
  MailEvent_State,
  MailEvent_StateSchema,
  MailEventSchema,
  MailEventView,
  ReconcileAction,
  ReconcileActionSchema,
  Transition_Actor,
  Transition_ActorSchema,
  TransitionSchema,
  type LegacyText,
  type MailEvent,
} from '@ziyixi/proto/todofy/ui/v1/mail_event_pb';
import { ReportKind, ReportKindSchema } from '@ziyixi/proto/todofy/ui/v1/reports_pb';
import {
  ActiveCountsSchema,
  BackupStatus_ErrorCode,
  BackupStatus_ErrorCodeSchema,
  BackupStatus_State,
  BackupStatus_StateSchema,
  BackupStatusSchema,
  GeminiBudgetSchema,
  ServiceStatusSchema,
  SwitchesSchema,
  type ActiveCounts,
  type ServiceStatus,
} from '@ziyixi/proto/todofy/ui/v1/status_pb';
import {
  SummarizeMailEventsResponseSchema,
  type SummarizeMailEventsRequest,
  type SummarizeMailEventsResponse,
} from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { fromWire, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';
import { UUID } from './contract.ts';
import type { DailyMetricsDay } from './metrics.ts';

export const TASK_ID = /^[0-9A-Za-z_-]{1,64}$/;
export const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
export const MIN_CURSOR_YEAR = 1970;
export const MAX_FILTER_CHARS = 200;
export const ETAG = /^[1-9][0-9]{0,15}$/;
export const MAX_INTEGER = 2 ** 52;
export const INT32_MAX = 2 ** 31 - 1;

export const Reason = {
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  UNAVAILABLE: 'UNAVAILABLE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  ETAG_MISMATCH: 'ETAG_MISMATCH',
  ACTION_NOT_ALLOWED: 'ACTION_NOT_ALLOWED',
  RATE_LIMITED: 'RATE_LIMITED',
  MAINTENANCE: 'MAINTENANCE',
  INTERNAL: 'INTERNAL',
} as const;
export type Reason = (typeof Reason)[keyof typeof Reason];

export class UiError extends Error {
  readonly reason: Reason;
  detail: MailEvent | null;
  readonly retryAfter: number | null;

  constructor(reason: Reason, detail: MailEvent | null = null, retryAfter: number | null = null) {
    super(reason);
    this.name = 'UiError';
    this.reason = reason;
    this.detail = detail;
    this.retryAfter = retryAfter;
  }
}

const EVENT_STATE_ENUM = wireEnum(MailEvent_StateSchema, MailEvent_State);
const EVENT_ERROR_ENUM = wireEnum(EventErrorCodeSchema, EventErrorCode);
const RECONCILE_ENUM = wireEnum(ReconcileActionSchema, ReconcileAction);
const ACTOR_ENUM = wireEnum(Transition_ActorSchema, Transition_Actor);
const BACKUP_STATE_ENUM = wireEnum(BackupStatus_StateSchema, BackupStatus_State);
const BACKUP_ERROR_ENUM = wireEnum(BackupStatus_ErrorCodeSchema, BackupStatus_ErrorCode);
const REPORT_KIND_ENUM = wireEnum(ReportKindSchema, ReportKind);

export function answer<Desc extends DescMessage>(schema: Desc, message: MessageShape<Desc>): string {
  return JSON.stringify(toWire(schema, message));
}

export function readRequest<Desc extends DescMessage>(schema: Desc, text: string): MessageShape<Desc> {
  try {
    return fromWire(schema, JSON.parse(text), { strict: true }).message;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof WireJsonError) {
      throw new UiError(Reason.BAD_REQUEST);
    }
    throw error;
  }
}

export function pageSize(value: number, defaultSize: number, maximum: number): number {
  if (value < 0) throw new UiError(Reason.BAD_REQUEST);
  return value === 0 ? defaultSize : Math.min(value, maximum);
}

export function resourceId(name: string, collection: string): string {
  const prefix = `${collection}/`;
  if (!name.startsWith(prefix) || name.slice(prefix.length).includes('/')) {
    throw new UiError(Reason.BAD_REQUEST);
  }
  return name.slice(prefix.length);
}

export function eventId(name: string): string {
  const value = resourceId(name, 'mailEvents');
  if (!UUID.test(value)) throw new UiError(Reason.NOT_FOUND);
  return value;
}

export function legacyKey(name: string): string {
  const value = resourceId(name, 'legacyTexts');
  if (!UUID.test(value)) throw new UiError(Reason.NOT_FOUND);
  return value;
}

export function etagVersion(etag: string): number {
  if (!ETAG.test(etag)) throw new UiError(Reason.ETAG_MISMATCH);
  const parsed = Number(etag);
  if (parsed > MAX_INTEGER) throw new UiError(Reason.ETAG_MISMATCH);
  return parsed;
}

/** ListMailEvents' filter: which events, and the seconds they were received in ([from, until); null: no bound). */
export interface EventFilter {
  readonly state: string | null;
  readonly attention: boolean;
  readonly from: number | null;
  readonly until: number | null;
}

/** The whole second a time restriction starts or ends at: rows keep whole seconds. */
function seconds(restriction: Restriction | undefined): number | null {
  return restriction === undefined ? null : Math.ceil(instantOf(restriction) / 1000);
}

/** A bare upper-case MailEvent.State name, as the ledger stores it. */
function stateName(restriction: Restriction): string {
  const { value, quoted } = restriction;
  const member = (MailEvent_State as Readonly<Record<string, number>>)[value];
  const name = quoted || value !== value.toUpperCase() || member === undefined ? null : EVENT_STATE_ENUM.name(member);
  if (name === null) throw new FilterError('not a state');
  return name;
}

export function eventFilter(text: string): EventFilter {
  try {
    const { literals, restrictions } = parseFilter(text, MAX_FILTER_CHARS);
    if (literals.length > 0) throw new FilterError('no literal');
    const by = restrictionsBy(restrictions, { state: ['='], attention: ['='], receive_time: ['>=', '<'] });
    const state = by.get('state =');
    const attention = by.get('attention =');
    if (attention !== undefined && (attention.quoted || attention.value !== 'true' || state !== undefined))
      throw new FilterError('attention = true, without a state');
    return {
      state: state === undefined ? null : stateName(state),
      attention: attention !== undefined,
      from: seconds(by.get('receive_time >=')),
      until: seconds(by.get('receive_time <')),
    };
  } catch (error) {
    if (error instanceof FilterError) throw new UiError(Reason.BAD_REQUEST);
    throw error;
  }
}

export function reconcileActionName(action: ReconcileAction): string | null {
  return RECONCILE_ENUM.name(action);
}

export function reconcileTaskId(action: ReconcileAction, taskId: string): string | null {
  if (action === ReconcileAction.TASK_CREATED) {
    if (!TASK_ID.test(taskId)) throw new UiError(Reason.BAD_REQUEST);
    return taskId;
  }
  if (taskId) throw new UiError(Reason.BAD_REQUEST);
  return null;
}

function cursorObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UiError(Reason.BAD_REQUEST);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UiError(Reason.BAD_REQUEST);
  }
  return value as Record<string, unknown>;
}

export function eventCursor(text: string | null): readonly [number, string] | null {
  const value = cursorObject(text);
  if (value === null) return null;
  const { at, id } = value;
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at > MAX_INTEGER) {
    throw new UiError(Reason.BAD_REQUEST);
  }
  if (typeof id !== 'string' || !UUID.test(id)) throw new UiError(Reason.BAD_REQUEST);
  return [at, id];
}

function isRealDay(day: string): boolean {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const mday = Number(day.slice(8, 10));
  if (year < MIN_CURSOR_YEAR || month < 1 || month > 12 || mday < 1 || mday > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, mday));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === mday;
}

export function dayCursor(text: string | null): string | null {
  const value = cursorObject(text);
  if (value === null) return null;
  const day = value['day'];
  if (typeof day !== 'string' || !DAY.test(day) || !isRealDay(day)) {
    throw new UiError(Reason.BAD_REQUEST);
  }
  return day;
}

export function cursorText(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}

function toTimestamp(iso: string | null | undefined): Timestamp | undefined {
  if (!iso) return undefined;
  return timestampFromDate(new Date(Date.parse(iso)));
}

function int32(value: number): number {
  return Math.min(Math.trunc(value), INT32_MAX);
}

export function checkListView(view: MailEventView): void {
  if (view === MailEventView.FULL) throw new UiError(Reason.BAD_REQUEST);
}

export function isFullView(view: MailEventView): boolean {
  return view !== MailEventView.BASIC;
}

export interface EventSummaryDict {
  readonly event_id: string;
  readonly state: string;
  readonly error_code: string | null;
  readonly attempt_count: number;
  readonly task_id: string | null;
  readonly received_at: string;
  readonly updated_at: string;
  readonly next_attempt_at: string | null;
  readonly attention: boolean;
  readonly imported: boolean;
  /** Which mail it is: its subject, and its summary in one sentence. */
  readonly subject: string | null;
  readonly brief: string | null;
}

export interface TransitionDict {
  readonly at: string;
  readonly from_state: string | null;
  readonly to_state: string;
  readonly error_code: string | null;
  readonly actor: string;
}

export interface EventDetailDict extends EventSummaryDict {
  readonly version: number;
  readonly crashes: number;
  readonly from: string | null;
  readonly summary: string | null;
  readonly summary_model: string | null;
  readonly todo_body: string | null;
  readonly todoist_request_id: string | null;
  readonly allowed_actions: readonly string[];
  readonly transitions: readonly TransitionDict[];
  readonly has_legacy_text: boolean;
  readonly canary?: boolean;
}

export function mailEvent(row: EventSummaryDict | EventDetailDict, full = true): MailEvent {
  const receiveTime = toTimestamp(row.received_at);
  const updateTime = toTimestamp(row.updated_at);
  const nextAttemptTime = toTimestamp(row.next_attempt_at);
  const base = {
    name: `mailEvents/${row.event_id}`,
    state: EVENT_STATE_ENUM.value(row.state) ?? MailEvent_State.UNSPECIFIED,
    errorCode: row.error_code
      ? (EVENT_ERROR_ENUM.value(row.error_code) ?? EventErrorCode.UNSPECIFIED)
      : EventErrorCode.UNSPECIFIED,
    attemptCount: row.attempt_count,
    taskId: row.task_id ?? '',
    ...(receiveTime === undefined ? {} : { receiveTime }),
    ...(updateTime === undefined ? {} : { updateTime }),
    ...(nextAttemptTime === undefined ? {} : { nextAttemptTime }),
    attention: row.attention,
    imported: row.imported,
    subject: row.subject ?? '',
    brief: row.brief ?? '',
  };
  if (!full) return create(MailEventSchema, base);
  const detail = row as EventDetailDict;
  return create(MailEventSchema, {
    ...base,
    version: int32(detail.version),
    etag: String(detail.version),
    crashCount: detail.crashes,
    sender: detail.from ?? '',
    summary: detail.summary ?? '',
    summaryModel: detail.summary_model ?? '',
    todoBody: detail.todo_body ?? '',
    todoistRequestId: detail.todoist_request_id ?? '',
    allowedActions: detail.allowed_actions.map((a) => RECONCILE_ENUM.value(a) ?? ReconcileAction.UNSPECIFIED),
    transitions: detail.transitions.map((step) => {
      const transitionTime = toTimestamp(step.at);
      return create(TransitionSchema, {
        ...(transitionTime === undefined ? {} : { transitionTime }),
        priorState: step.from_state
          ? (EVENT_STATE_ENUM.value(step.from_state) ?? MailEvent_State.UNSPECIFIED)
          : MailEvent_State.UNSPECIFIED,
        state: EVENT_STATE_ENUM.value(step.to_state) ?? MailEvent_State.UNSPECIFIED,
        errorCode: step.error_code
          ? (EVENT_ERROR_ENUM.value(step.error_code) ?? EventErrorCode.UNSPECIFIED)
          : EventErrorCode.UNSPECIFIED,
        actor: ACTOR_ENUM.value(step.actor) ?? Transition_Actor.UNSPECIFIED,
      });
    }),
    legacyText: detail.has_legacy_text ? `legacyTexts/${detail.event_id}` : '',
    canary: Boolean(detail.canary),
  });
}

/** The events of each active state among `counts` (by state). */
function activeCounts(counts: Readonly<Record<string, number>>): ActiveCounts {
  return create(ActiveCountsSchema, {
    pendingCount: counts['pending'] ?? 0,
    summarizingCount: counts['summarizing'] ?? 0,
    summarizedCount: counts['summarized'] ?? 0,
    todoSendingCount: counts['todo_sending'] ?? 0,
    todoUnknownCount: counts['todo_unknown'] ?? 0,
    todoCreatedCount: counts['todo_created'] ?? 0,
    failedSummaryCount: counts['failed_summary'] ?? 0,
  });
}

/** The events one local day received: how many in each state, and how many of them need the owner. */
export interface EventDayDict {
  readonly day: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly attention: number;
}

export function mailEventDays(start: string | null, days: readonly EventDayDict[]): SummarizeMailEventsResponse {
  const startTime = toTimestamp(start);
  return create(SummarizeMailEventsResponseSchema, {
    ...(startTime === undefined ? {} : { startTime }),
    days: days.map(({ day, counts, attention }) =>
      create(MailEventDaySchema, {
        day,
        activeCounts: activeCounts(counts),
        completeCount: counts['complete'] ?? 0,
        ignoredCount: counts['ignored'] ?? 0,
        attentionCount: attention,
      }),
    ),
  });
}

/** A stretch of time in epoch seconds, its end left out. */
export interface SecondsRange {
  readonly from: number;
  readonly until: number;
}

/** The longest stretch counted by the hour: two local days, and what a clock change may add to them. */
const HOURS_MAX_SECONDS = 50 * 3600;

/** The stretch whose hours a summary was asked for; null when it was asked for the days. */
export function hoursAsked({ hoursStartTime, hoursEndTime }: SummarizeMailEventsRequest): SecondsRange | null {
  if (hoursStartTime === undefined && hoursEndTime === undefined) return null;
  if (hoursStartTime === undefined || hoursEndTime === undefined) throw new UiError(Reason.BAD_REQUEST);
  const [from, until] = [timestampMs(hoursStartTime) / 1000, timestampMs(hoursEndTime) / 1000];
  if (!(until > from && until - from <= HOURS_MAX_SECONDS)) throw new UiError(Reason.BAD_REQUEST);
  return { from, until };
}

/** The events one hour received: when it began, and how many are in each state. */
export interface EventHourDict {
  readonly start: string;
  readonly counts: Readonly<Record<string, number>>;
}

export function mailEventHours(hours: readonly EventHourDict[]): SummarizeMailEventsResponse {
  return create(SummarizeMailEventsResponseSchema, {
    hours: hours.map(({ start, counts }) =>
      create(MailEventHourSchema, {
        startTime: timestampFromDate(new Date(start)),
        activeCounts: activeCounts(counts),
        completeCount: counts['complete'] ?? 0,
        ignoredCount: counts['ignored'] ?? 0,
      }),
    ),
  });
}

export interface OverviewDict {
  readonly build: string;
  readonly now: string;
  readonly flags: {
    readonly maintenance_mode: boolean;
    readonly processing_paused: boolean;
  };
  readonly counts: Readonly<Record<string, number>>;
  readonly attention_count: number;
  readonly received_24h: number;
  readonly next_alarm_at: string | null;
  readonly oldest_due_at: string | null;
  readonly gemini: {
    readonly day: string;
    readonly token_budget: number;
    readonly reserved_tokens: number;
    readonly used_tokens: number;
    readonly calls: number;
    readonly models: readonly string[];
    readonly email_models: readonly string[];
    readonly summary_token_limit: number;
    readonly held_summaries: number;
  };
  readonly backup: {
    readonly status: string;
    readonly last_backup_at: string | null;
    readonly last_backup_key: string | null;
    readonly last_backup_bytes: number;
    readonly last_backup_rows: number;
    readonly last_failure_at: string | null;
    readonly last_error_code: string | null;
    readonly next_backup_at: string | null;
  };
}

export function serviceStatus(overview: OverviewDict): ServiceStatus {
  const { flags, counts, gemini, backup } = overview;
  const readTime = toTimestamp(overview.now);
  const nextAlarmTime = toTimestamp(overview.next_alarm_at);
  const oldestDueTime = toTimestamp(overview.oldest_due_at);
  const lastBackupTime = toTimestamp(backup.last_backup_at);
  const lastFailureTime = toTimestamp(backup.last_failure_at);
  const nextBackupTime = toTimestamp(backup.next_backup_at);
  return create(ServiceStatusSchema, {
    name: 'serviceStatus',
    build: overview.build,
    ...(readTime === undefined ? {} : { readTime }),
    switches: create(SwitchesSchema, {
      maintenanceMode: flags.maintenance_mode,
      processingPaused: flags.processing_paused,
    }),
    activeCounts: activeCounts(counts),
    attentionCount: overview.attention_count,
    receivedLastDayCount: overview.received_24h,
    ...(nextAlarmTime === undefined ? {} : { nextAlarmTime }),
    ...(oldestDueTime === undefined ? {} : { oldestDueTime }),
    gemini: create(GeminiBudgetSchema, {
      day: gemini.day,
      tokenBudget: int32(gemini.token_budget),
      reservedTokens: int32(gemini.reserved_tokens),
      usedTokens: int32(gemini.used_tokens),
      callCount: gemini.calls,
      models: [...gemini.models],
      emailModels: [...gemini.email_models],
      summaryTokenLimit: int32(gemini.summary_token_limit),
      heldSummaryCount: gemini.held_summaries,
    }),
    backup: create(BackupStatusSchema, {
      state: BACKUP_STATE_ENUM.value(backup.status) ?? BackupStatus_State.UNSPECIFIED,
      ...(lastBackupTime === undefined ? {} : { lastBackupTime }),
      lastBackupKey: backup.last_backup_key ?? '',
      lastBackupSizeBytes: int32(backup.last_backup_bytes),
      lastBackupRowCount: int32(backup.last_backup_rows),
      ...(lastFailureTime === undefined ? {} : { lastFailureTime }),
      lastErrorCode: backup.last_error_code
        ? (BACKUP_ERROR_ENUM.value(backup.last_error_code) ?? BackupStatus_ErrorCode.UNSPECIFIED)
        : BackupStatus_ErrorCode.UNSPECIFIED,
      ...(nextBackupTime === undefined ? {} : { nextBackupTime }),
    }),
  });
}

export function metricDay(day: DailyMetricsDay): MetricDay {
  const geminiTokens: Record<string, number> = {};
  for (const [model, tokens] of Object.entries(day.gemini_tokens)) {
    geminiTokens[model] = int32(tokens);
  }
  return create(MetricDaySchema, {
    name: `metricDays/${day.day}`,
    recorded: day.recorded,
    receivedCount: day.mails_received,
    completedCount: day.mails_completed,
    failedCount: day.mails_failed,
    ...(day.latency_p50_seconds === null ? {} : { latencyP50Seconds: day.latency_p50_seconds }),
    ...(day.latency_p90_seconds === null ? {} : { latencyP90Seconds: day.latency_p90_seconds }),
    geminiCallCount: day.gemini_calls,
    geminiTokens,
    todoistCreateCount: day.todoist_creates,
    todoistLookupCount: day.todoist_lookups,
  });
}

export interface LegacyTextDict {
  readonly event_id: string;
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly text: string;
}

export function legacyText(key: string, text: LegacyTextDict): LegacyText {
  const createTime = toTimestamp(text.created_at);
  const expireTime = toTimestamp(text.expires_at);
  return create(LegacyTextSchema, {
    name: `legacyTexts/${key}`,
    ...(createTime === undefined ? {} : { createTime }),
    ...(expireTime === undefined ? {} : { expireTime }),
    text: text.text,
  });
}

export function summaryReportMessage(document: unknown): SummaryReport | null {
  try {
    return fromWire(SummaryReportSchema, document).message;
  } catch (error) {
    if (error instanceof WireJsonError) return null;
    throw error;
  }
}

export function recommendationReportMessage(document: unknown): RecommendationReport | null {
  try {
    return fromWire(RecommendationReportSchema, document).message;
  } catch (error) {
    if (error instanceof WireJsonError) return null;
    throw error;
  }
}

export function reportKindName(kind: ReportKind): string {
  const name = REPORT_KIND_ENUM.name(kind);
  if (name === null) throw new UiError(Reason.BAD_REQUEST);
  return name;
}

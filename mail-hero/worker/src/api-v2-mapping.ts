// The owner API's rows as mailhero.ui.v2 messages (api-v2.ts answers them). A row is read loosely, each value checked where it is used: a value of another type maps to the
// field's default, never to a failure.
import { create } from '@ziyixi/proto/protobuf';
import { timestampDate, timestampFromDate, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import {
  DeliveryAttempt_Outcome,
  DeliveryAttemptSchema,
  DeliverySchema,
  Delivery_RetryMode,
  Delivery_State,
  type Delivery,
  type DeliveryAttempt,
} from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Endpoint_AuthType, EndpointSchema, type Endpoint } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import { MessageExcerptSchema, type MessageExcerpt } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import {
  Attachment_OmittedReason,
  Attachment_StorageState,
  Message_DeliveryState,
  Message_ParseState,
  MessageContentSchema,
  MessageNoteSchema,
  MessageNote_Tier,
  MessageSchema,
  ReceiveMode,
  type Message,
  type MessageNote,
} from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import {
  ActiveAlert_Severity,
  OverviewSchema,
  SettingsSchema,
  SetupCheck_Result,
  SetupStatusSchema,
  type Overview,
  type SchedulerStatus,
  type Settings,
  type SetupStatus,
} from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import type { Row } from './api-common.ts';
import type { MessageExcerptSource, ParsedRecord } from './api-messages.ts';
import type { Note } from './api-notes.ts';

/** The API's own paths (google.api.http bindings and the downloads next to them). */
export const API_PREFIX = '/api/v2/';

/** AIP-154: the etag of a version. Opaque to clients; Mail Hero writes the version's decimal digits. */
export function etagOf(version: number): string {
  return String(version);
}

/** A stored ISO time as a Timestamp; unset for none, or one the profile cannot write (outside the years 1-9999). */
export function ts(value: unknown): Timestamp | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const date = new Date(value);
  const year = date.getUTCFullYear();
  return Number.isFinite(date.getTime()) && year >= 1 && year <= 9999 ? timestampFromDate(date) : undefined;
}
export function iso(value: Timestamp | undefined): string | null {
  return value === undefined ? null : timestampDate(value).toISOString();
}
/** The enum value a stored lower-case name stands for (UNSPECIFIED for none or an unknown one). */
function enumOf<E extends Readonly<Record<string, number>>>(values: E, name: unknown): E[keyof E] {
  const key = typeof name === 'string' ? name.toUpperCase() : '';
  return key !== 'UNSPECIFIED' && Object.hasOwn(values, key)
    ? values[key as keyof E]
    : values['UNSPECIFIED' as keyof E];
}
/** The lower-case name of an enum value (null for UNSPECIFIED or one this build does not know). */
export function nameOf(values: Readonly<Record<string, number>>, value: number): string | null {
  const entry = Object.entries(values).find(([, number]) => number === value);
  return entry === undefined || entry[0] === 'UNSPECIFIED' ? null : entry[0].toLowerCase();
}
export const int = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : Number(value) || 0;
export const text = (value: unknown): string =>
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- a value of another type reads as JavaScript writes it, as it always has
  typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);

export function toMessage(row: Row): Message {
  const id = text(row.id);
  return create(MessageSchema, {
    name: `messages/${id}`,
    subject: text(row.subject),
    sender: text(row.from),
    receiveTime: ts(row.received_at),
    lastReceiveTime: ts(row.last_received_at),
    arrivalCount: int(row.arrival_count),
    sizeBytes: int(row.size_bytes),
    parseState: enumOf(Message_ParseState, row.parse_state),
    parseError: text(row.parse_error),
    deliveryState: enumOf(Message_DeliveryState, row.delivery_state),
    deliveryCount: int(row.delivery_count),
    hasAttachments: !!row.has_attachment,
    snippet: text(row.preview),
    searchIndexTruncated: !!row.search_index_truncated,
    read: !!row.read_at,
    readTime: ts(row.read_at),
    rawExpireTime: ts(row.raw_expired_at),
    contentDeleteTime: ts(row.content_deleted_at),
    envelopeSender: text(row.envelope_from),
    envelopeRecipient: text(row.envelope_recipient),
    rawSha256: text(row.raw_sha256),
    receiveMode: enumOf(ReceiveMode, row.receive_mode),
    rawDownloadUri: !row.content_deleted_at && !row.raw_expired_at ? `${API_PREFIX}messages/${id}/raw` : '',
    etag: etagOf(int(row.version)),
  });
}

export function toNote({ id, tier, brief, taskId }: Note): MessageNote {
  return create(MessageNoteSchema, {
    message: `messages/${id}`,
    tier: enumOf(MessageNote_Tier, tier),
    brief,
    taskId,
  });
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const object = (value: unknown): Row => (value !== null && typeof value === 'object' ? (value as Row) : {});
const toRecipients = (value: unknown): Array<{ address: string; displayName?: string }> =>
  list(value).map((item) =>
    typeof item === 'string'
      ? { address: item }
      : { address: text(object(item).address), displayName: text(object(item).name) },
  );

/** Default and hard ceiling on MessageExcerpt.text, in Unicode characters (code points). */
export const EXCERPT_MAX_CHARS = 16_000;

/** Truncates `value` to at most `limit` Unicode code points without splitting surrogate pairs. */
function truncateChars(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  const chars = Array.from(value);
  if (chars.length <= limit) return { text: value, truncated: false };
  return { text: chars.slice(0, limit).join(''), truncated: true };
}

/** The parsed record of message `id` as its MessageContent. The record is the parser's: shapes are checked loosely. */
export function toContent(id: string, parsed: ParsedRecord): ReturnType<typeof create<typeof MessageContentSchema>> {
  return create(MessageContentSchema, {
    name: `messages/${id}/content`,
    recipients: toRecipients(parsed.to),
    sendTime: ts(parsed.sent_at),
    rfcMessageId: text(parsed.rfc_message_id),
    text: text(parsed.text),
    html: text(parsed.html),
    headers: list(parsed.headers).map((item) => ({ key: text(object(item).key), value: text(object(item).value) })),
    attachments: list(parsed.attachments).map((item) => {
      const attachment = object(item),
        partID = text(attachment.part_id);
      const stored = attachment.storage_status !== 'omitted' && !!attachment.r2_key;
      return {
        partId: partID,
        filename: text(attachment.filename),
        mimeType: text(attachment.content_type),
        sizeBytes: int(attachment.size_bytes ?? attachment.size),
        storageState: enumOf(Attachment_StorageState, attachment.storage_status),
        omittedReason: enumOf(Attachment_OmittedReason, attachment.omitted_reason),
        downloadUri: stored ? `${API_PREFIX}messages/${id}/attachments/${encodeURIComponent(partID)}` : '',
      };
    }),
    needsReview: parsed.needs_review === true,
    warnings: list(parsed.warnings).map(text),
    textTruncated: parsed.text_truncated === true,
    originalTextBytes: int(parsed.original_text_bytes),
    htmlOmitted: parsed.html_omitted === true,
    omittedAttachmentCount: int(parsed.attachments_omitted_count),
    contentPolicyVersion: text(parsed.content_policy_version),
  });
}

/** Bounded plain-text excerpt of one archived message (no HTML, no raw headers). */
export function toExcerpt({ message, parsed }: MessageExcerptSource, maxChars: number): MessageExcerpt {
  const limit = maxChars === 0 ? EXCERPT_MAX_CHARS : Math.min(maxChars, EXCERPT_MAX_CHARS);
  const excerpt = truncateChars(text(parsed.text), limit);
  return create(MessageExcerptSchema, {
    name: `messages/${text(message.id)}`,
    subject: text(message.subject),
    sender: text(message.from),
    recipients: toRecipients(parsed.to),
    receiveTime: ts(message.received_at),
    sendTime: ts(parsed.sent_at),
    text: excerpt.text,
    textTruncated: parsed.text_truncated === true || excerpt.truncated,
    attachmentNames: list(parsed.attachments)
      .map((item) => text(object(item).filename))
      .filter((name) => name !== ''),
    warnings: list(parsed.warnings).map(text),
  });
}

export function toDelivery(row: Row): Delivery {
  const state = enumOf(Delivery_State, row.state);
  // The row keeps the time its last attempt computed; a delivery that has ended is never tried again.
  const waits = state === Delivery_State.PENDING || state === Delivery_State.RETRY_WAIT;
  return create(DeliverySchema, {
    name: `deliveries/${text(row.event_id)}`,
    message: `messages/${text(row.message_id)}`,
    endpoint: `endpoints/${text(row.endpoint_id)}`,
    endpointDisplayName: text(row.endpoint_label),
    endpointUri: text(row.endpoint_url),
    subject: text(row.subject),
    sender: text(row.from),
    state,
    effectiveState: enumOf(Delivery_State, row.effective_state),
    attemptCount: int(row.attempt_count),
    createTime: ts(row.created_at),
    nextAttemptTime: waits ? ts(row.next_attempt_at) : undefined,
    deliverTime: ts(row.delivered_at),
    lastError: text(row.last_error),
    generation: int(row.generation),
    sourceDelivery: row.replay_of_event_id ? `deliveries/${text(row.replay_of_event_id)}` : '',
    retryMode: enumOf(Delivery_RetryMode, row.retry_mode),
    contentDeleted: !!row.content_deleted,
    canary: !!row.canary,
  });
}

export function toAttempt(eventID: string, row: Row): DeliveryAttempt {
  return create(DeliveryAttemptSchema, {
    name: `deliveries/${eventID}/attempts/${int(row.attempt_no)}`,
    startTime: ts(row.started_at),
    finishTime: ts(row.finished_at),
    httpStatus: int(row.http_status),
    durationMs: int(row.duration_ms),
    outcome: enumOf(DeliveryAttempt_Outcome, row.outcome),
    errorCode: text(row.error_code),
  });
}

export function toEndpoint(row: Row): Endpoint {
  return create(EndpointSchema, {
    name: `endpoints/${text(row.id)}`,
    displayName: text(row.label),
    uri: text(row.url),
    authType: enumOf(Endpoint_AuthType, row.auth_type),
    credentialConfigured: !!row.credential_configured,
    ratePerMinute: int(row.rate_per_minute),
    timeoutSeconds: int(row.timeout_seconds),
    paused: !!row.paused,
    pausedReason: text(row.paused_reason),
    blockedReason: text(row.blocked_reason),
    blockExpireTime: ts(row.blocked_until),
    blockedRecheckCount: int(row.blocked_rechecks),
    etag: etagOf(int(row.version)),
  });
}

export const days = (value: unknown): number | undefined =>
  value === null || value === undefined ? undefined : int(value);
export const bytes = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0;

export function toSettings(row: Row): Settings {
  return create(SettingsSchema, {
    name: 'settings',
    receiveAddress: text(row.receive_address),
    mode: enumOf(ReceiveMode, row.mode),
    currentEndpoint: row.current_endpoint_id ? `endpoints/${text(row.current_endpoint_id)}` : '',
    sendPaused: !!row.send_paused,
    effectiveSendPaused: !!row.effective_send_paused,
    maintenanceMode: !!row.maintenance_mode,
    rawRetentionDays: days(row.raw_retention_days),
    contentRetentionDays: days(row.content_retention_days),
    ledgerRetentionDays: int(row.ledger_retention_days),
    resolvedRetentionDays: days(row.resolved_retention_days),
    lifecyclePolicyVersion: int(row.lifecycle_policy_version),
    logicalBytes: bytes(row.logical_bytes),
    logicalLimitBytes: bytes(row.logical_limit_bytes),
    databaseBytes:
      row.database_bytes === null || row.database_bytes === undefined ? undefined : bytes(row.database_bytes),
    lastBackupTime: ts(row.last_backup_at),
    etag: etagOf(int(row.version)),
  });
}

function toScheduler(row: Row): SchedulerStatus {
  if (!row.available)
    return {
      $typeName: 'mailhero.ui.v2.SchedulerStatus',
      available: false,
      pendingJobCount: 0,
      failedJobCount: 0,
      capacityInitialized: false,
    };
  const capacity = row.capacity as Row | null;
  const initialized = capacity?.initialized === true;
  return {
    $typeName: 'mailhero.ui.v2.SchedulerStatus',
    available: true,
    pendingJobCount: int(row.pending),
    failedJobCount: int(row.failed),
    oldestJobTime: ts(row.oldest_at),
    nextAlarmTime: ts(row.next_alarm_at),
    capacityInitialized: initialized,
    ...(initialized
      ? { capacityUsedBytes: bytes(capacity.used_bytes), capacityReservedBytes: bytes(capacity.reserved_bytes) }
      : {}),
  };
}

export function toOverview(value: Row): Overview {
  const counts = value.counts as Row,
    storage = value.storage as Row,
    alerts = value.alerts as Row;
  return create(OverviewSchema, {
    name: 'overview',
    receiveAddress: text(value.receive_address),
    messageCount: int(counts.messages),
    pendingDeliveryCount: int(counts.pending),
    failedDeliveryCount: int(counts.failed),
    deliveredCount: int(counts.delivered),
    parseFailedCount: int(counts.parse_failed),
    logicalBytes: bytes(storage.logical_bytes),
    logicalLimitBytes: bytes(storage.limit_bytes),
    databaseBytes:
      storage.database_bytes === null || storage.database_bytes === undefined
        ? undefined
        : bytes(storage.database_bytes),
    pendingPhysicalDeleteBytes: bytes(storage.pending_physical_delete_bytes),
    lastBackupTime: ts((value.backup as Row).last_at),
    sendPaused: !!value.send_paused,
    scheduler: toScheduler(value.scheduler as Row),
    activeAlerts: (alerts.active as Row[]).map((alert) => ({
      code: text(alert.code),
      severity: enumOf(ActiveAlert_Severity, alert.severity),
      metrics: Object.fromEntries(
        Object.entries((alert.metrics ?? {}) as Row).filter(
          (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
        ),
      ),
      firstSeenTime: ts(alert.first_seen_at),
      lastSeenTime: ts(alert.last_seen_at),
    })),
    warnings: (value.warnings as string[]).map(text),
  });
}

export function toSetupStatus(value: Row): SetupStatus {
  return create(SetupStatusSchema, {
    name: 'setupStatus',
    receiveAddress: text(value.receive_address),
    addressValid: !!value.address_valid,
    scheduler: toScheduler(value.scheduler as Row),
    lastReceiveTime: ts(value.last_received_at),
    checks: (value.checks as Row[]).map((check) => ({
      id: text(check.id),
      label: text(check.label),
      result: enumOf(SetupCheck_Result, check.status),
      detail: text(check.detail),
    })),
  });
}

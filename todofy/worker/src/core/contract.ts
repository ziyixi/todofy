/**
 * Validation of Mail Hero `mail.received.v1` events (proto/mailhero/webhook/v1/mail_received.proto).
 */
import {
  MailReceivedEventSchema,
  MailSchema,
  OmittedReason,
  OmittedReasonSchema,
  StorageStatus,
  StorageStatusSchema,
  type MailReceivedEvent,
} from '@ziyixi/proto/mailhero/webhook/v1/mail_received_pb';
import { fieldRules, fromWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';

export const EVENT_TYPE = 'mail.received.v1';
export const MAX_EVENT_BYTES = 1 << 20;
export const MAX_SUBJECT_BYTES = 4096;
export const MAX_TEXT_BYTES = 256 << 10;
export const MAX_ADDRESSES = fieldRules(MailSchema.field.from).maxItems || 50;
export const MAX_ATTACHMENTS = fieldRules(MailSchema.field.attachments).maxItems || 50;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RFC3339 =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(Z|([+-])([0-9]{2}):([0-9]{2}))$/;
const JS_OUT_OF_RANGE = /^(?:[+-][0-9]{6}|0000)-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z$/;
const ZERO_MS = new Date('0001-01-01T00:00:00Z').getTime();

const FIELD_REASONS: Readonly<Record<string, string>> = {
  type: 'type',
  event_id: 'uuid',
  received_at: 'timestamp',
  'message.id': 'uuid',
  'message.sent_at': 'timestamp',
};

const STORAGE_STATUS = wireEnum(StorageStatusSchema, StorageStatus);
const OMITTED_REASON = wireEnum(OmittedReasonSchema, OmittedReason);
const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export class ContractError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'ContractError';
    this.reason = reason;
  }
}

export interface Address {
  readonly address: string;
  readonly name: string;
}

export interface Attachment {
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
  readonly storageStatus: string | null;
  readonly omittedReason: string | null;
}

export interface MailEvent {
  readonly eventId: string;
  readonly receivedAt: Date;
  readonly messageId: string;
  readonly fromAddresses: readonly Address[];
  readonly toAddresses: readonly Address[];
  readonly subject: string;
  readonly sentAt: Date | null;
  readonly rfcMessageId: string | null;
  readonly text: string;
  readonly attachments: readonly Attachment[];
  readonly textTruncated: boolean;
  readonly originalTextBytes: number | null;
  readonly htmlOmitted: boolean;
  readonly needsReview: boolean;
  readonly warnings: readonly string[];
  readonly contentPolicyVersion: string;
  readonly attachmentsOmittedCount: number;
  readonly canaryRunId: string | null;
  readonly unreadable: boolean;
}

export function utf8Len(value: string): number {
  if (!value.isWellFormed()) throw new ContractError('invalid_text');
  return encoder.encode(value).byteLength;
}

function parseTimestamp(value: string): Date {
  const match = RFC3339.exec(value);
  if (match === null) throw new ContractError('timestamp');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new ContractError('timestamp');
  }
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, 0);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new ContractError('timestamp');
  }
  const tz = match[8];
  let offsetMs = 0;
  if (tz !== undefined && tz !== 'Z') {
    const tzH = Number(match[10]);
    const tzM = Number(match[11]);
    if (tzH > 23 || tzM > 59) throw new ContractError('timestamp');
    offsetMs = (match[9] === '+' ? 1 : -1) * (tzH * 60 + tzM) * 60_000;
  }
  const frac = match[7] !== undefined ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0;
  return new Date(probe.getTime() + frac - offsetMs);
}

function parseSentAt(value: string | undefined): Date | null {
  if (value === undefined || JS_OUT_OF_RANGE.test(value)) return null;
  return parseTimestamp(value);
}

function mapWireReason(message: string, document: unknown): string {
  const sep = message.indexOf(': ');
  const path = sep === -1 ? message : message.slice(0, sep);
  const rule = sep === -1 ? '' : message.slice(sep + 2);
  if (path === 'canary' || path.startsWith('canary.')) return 'canary';
  if (rule.startsWith('no value of')) return 'empty';
  if (rule === 'missing' || path === '$' || path === 'message') return 'shape';
  if (
    path === 'received_at' &&
    typeof document === 'object' &&
    document !== null &&
    typeof (document as Record<string, unknown>)['received_at'] === 'string' &&
    RFC3339.test((document as Record<string, unknown>)['received_at'] as string)
  ) {
    return 'received_at';
  }
  const mapped = FIELD_REASONS[path];
  if (mapped !== undefined) return mapped;
  if (rule.startsWith('more than')) return 'too_many';
  if (rule.startsWith('required when')) return 'policy';
  if (path.startsWith('message.attachments[') && (path.endsWith('storage_status') || path.endsWith('omitted_reason'))) {
    return 'attachment';
  }
  return 'shape';
}

function checkStringsWellFormed(read: MailReceivedEvent): void {
  const message = read.message;
  if (message === undefined) throw new ContractError('shape');
  const check = (value: string | undefined): void => {
    if (value !== undefined && !value.isWellFormed()) throw new ContractError('invalid_text');
  };
  check(read.receivedAt);
  check(read.canary?.runId);
  for (const addr of [...message.from, ...message.to]) {
    check(addr.address);
    check(addr.name);
  }
  check(message.subject);
  check(message.text);
  for (const warning of message.warnings) check(warning);
  check(message.sentAt);
  check(message.rfcMessageId);
  check(message.contentPolicyVersion);
  for (const attachment of message.attachments) {
    check(attachment.filename);
    check(attachment.contentType);
  }
}

function checkContentPolicy(event: MailEvent): void {
  const size = utf8Len(event.text);
  const original = event.originalTextBytes;
  if (original !== null && (original < size || (!event.textTruncated && original !== size))) {
    throw new ContractError('policy');
  }
  if (event.textTruncated && (original === null || original <= size)) {
    throw new ContractError('policy');
  }
}

/** Validate the exact webhook bytes and return the typed event. */
export function parseMailEvent(raw: Uint8Array): MailEvent {
  if (raw.byteLength === 0 || raw.byteLength > MAX_EVENT_BYTES) throw new ContractError('size');
  let document: unknown;
  try {
    document = JSON.parse(utf8Decoder.decode(raw));
  } catch {
    throw new ContractError('json');
  }
  let read: MailReceivedEvent;
  try {
    read = fromWire(MailReceivedEventSchema, document).message;
  } catch (error) {
    if (error instanceof WireJsonError) {
      throw new ContractError(mapWireReason(error.message, document));
    }
    throw new ContractError('shape');
  }
  const message = read.message;
  if (message === undefined) throw new ContractError('shape');
  checkStringsWellFormed(read);
  const receivedAt = parseTimestamp(read.receivedAt);
  if (receivedAt.getTime() === ZERO_MS) throw new ContractError('received_at');
  if (utf8Len(message.subject) > MAX_SUBJECT_BYTES || utf8Len(message.text) > MAX_TEXT_BYTES) {
    throw new ContractError('too_long');
  }
  const textTruncated = Boolean(message.textTruncated);
  const htmlOmitted = Boolean(message.htmlOmitted);
  const needsReview = Boolean(message.needsReview);
  const event: MailEvent = {
    eventId: read.eventId,
    receivedAt,
    messageId: message.id,
    fromAddresses: message.from.map((a) => ({ address: a.address, name: a.name })),
    toAddresses: message.to.map((a) => ({ address: a.address, name: a.name })),
    subject: message.subject,
    sentAt: parseSentAt(message.sentAt),
    rfcMessageId: message.rfcMessageId ?? null,
    text: message.text,
    attachments: message.attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      storageStatus: STORAGE_STATUS.name(a.storageStatus),
      omittedReason: OMITTED_REASON.name(a.omittedReason),
    })),
    textTruncated,
    originalTextBytes: message.originalTextBytes ?? null,
    htmlOmitted,
    needsReview,
    warnings: [...message.warnings],
    contentPolicyVersion: message.contentPolicyVersion ?? '',
    attachmentsOmittedCount: message.attachmentsOmittedCount ?? 0,
    canaryRunId: read.canary === undefined ? null : read.canary.runId,
    unreadable: needsReview || (htmlOmitted && message.text.trim() === ''),
  };
  checkContentPolicy(event);
  return event;
}

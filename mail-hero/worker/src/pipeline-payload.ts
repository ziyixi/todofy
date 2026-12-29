/** mail.received.v1's event bytes (proto/mailhero/webhook/v1/mail_received.proto) and the synthetic messages that
 * connection tests and canaries send through the same builder. */
import { create } from '@ziyixi/proto/protobuf';
import {
  file_mailhero_webhook_v1_mail_received,
  MailReceivedEventSchema,
  OmittedReason,
  OmittedReasonSchema,
  StorageStatus,
  StorageStatusSchema,
} from '@ziyixi/proto/mailhero/webhook/v1/mail_received_pb';
import { formatMatches, toWire, wireEnum, WireJsonError, type WireEnum } from '@ziyixi/proto/wire-json';
import type { ParsedMail } from './parser.ts';
import { webhookContent } from './content-policy.ts';
import { error, utf8 } from './pipeline-common.ts';

/** Whether `runID` is a canary run ID: mail.received.v1's RunId format (`canary.run_id`), read from the IDL. */
export const isCanaryRunID = (runID: string): boolean =>
  formatMatches(file_mailhero_webhook_v1_mail_received, 'RunId', runID);
const STORAGE_STATUS = wireEnum(StorageStatusSchema, StorageStatus);
const OMITTED_REASON = wireEnum(OmittedReasonSchema, OmittedReason);
/** An attachment enum's value by its wire name: undefined for none, a refusal for a name the contract lacks. */
function enumValue<E extends Readonly<Record<string, number>>>(
  table: WireEnum<E>,
  name: string | undefined,
): E[keyof E] | undefined {
  if (name === undefined) return undefined;
  const value = table.value(name);
  if (value === undefined) error(422, 'invalid_payload');
  return value;
}
/** `{ [name]: value }`, or nothing when there is no value: a field the event then does not have. */
const optional = <K extends string, V>(name: K, value: V | null | undefined): { [P in K]?: V } =>
  value === undefined || value === null ? {} : ({ [name]: value } as { [P in K]: V });
/** An address as the event carries it. The parsed record comes back from R2, where a record an earlier parser stored
 * may lack a name. */
const eventAddress = (a: { address: string; name?: string }) => ({ address: a.address, name: a.name ?? '' });
/** Whether an entry of To is `own`. One that the parser could not read has no address, only its whole text as name. */
function isOwn(entry: { address: string; name: string }, own: string): boolean {
  const address = own.toLowerCase();
  return entry.address.toLowerCase() === address || (!entry.address && entry.name.toLowerCase().includes(address));
}
/** What one event is built from. */
interface PayloadInput {
  eventID: string;
  messageID: string;
  receivedAt: string;
  parsed: ParsedMail;
  /** The address the mail was received at; it and `currentAddress` (by default the same) leave the event's To list. */
  address: string;
  currentAddress?: string;
  canary?: { run_id: string } | undefined;
}
/** The frozen bytes of a NEW mail.received.v1 event (proto/mailhero/webhook/v1/mail_received.proto), built as a
 * generated message and written by the wire codec, which checks every rule of the contract first (UUIDs, times, the
 * canary's run ID, list sizes, a subject or a text that is Visible...) and whose refusal is 422 invalid_payload.
 * Called once per event: its bytes go to R2 (payload/<eventID>.json) and every retry resends them; nothing builds an
 * event twice. `canary` marks a synthetic end-to-end canary event (contracts/ops-v1): consumers must not act on it.
 * Without it the bytes are exactly those of earlier releases. What the IDL cannot say is checked here: the subject's
 * 4 KiB and the event's 1 MiB of UTF-8, a blank subject and text by ECMAScript's trim() too (it also strips U+FEFF,
 * which Visible keeps), and the To header's 50 addresses before Mail Hero's own address is taken out (the event's
 * maxItems counts after; a message listed to 51 has always been refused). Runs in the coordinator only (createDelivery):
 * a message's parsed record reaches megabytes, beyond a Worker request's CPU. */
export function buildPayload(input: PayloadInput): string {
  const { eventID, messageID, receivedAt, parsed, address, canary } = input;
  const currentAddress = input.currentAddress ?? address;
  const content = webhookContent(parsed);
  if (
    utf8.encode(parsed.subject).length > 4096 ||
    parsed.to.length > 50 ||
    (!parsed.subject.trim() && !content.text.trim())
  )
    error(422, 'invalid_payload');
  const event = create(MailReceivedEventSchema, {
    type: 'mail.received.v1',
    eventId: eventID,
    receivedAt,
    ...(canary ? { canary: { runId: canary.run_id } } : {}),
    message: {
      id: messageID,
      from: parsed.from.map(eventAddress),
      to: parsed.to.map(eventAddress).filter((to) => !isOwn(to, address) && !isOwn(to, currentAddress)),
      subject: parsed.subject,
      ...optional('sentAt', parsed.sent_at),
      ...optional('rfcMessageId', parsed.rfc_message_id),
      text: content.text,
      textTruncated: content.text_truncated,
      originalTextBytes: content.original_text_bytes,
      htmlOmitted: content.html_omitted,
      needsReview: content.needs_review,
      warnings: content.warnings,
      contentPolicyVersion: content.content_policy_version,
      attachmentsOmittedCount: content.attachments_omitted_count,
      attachments: content.attachments.map((a) => ({
        filename: a.filename,
        contentType: a.content_type,
        size: a.size,
        ...optional('storageStatus', enumValue(STORAGE_STATUS, a.storage_status)),
        ...optional('omittedReason', enumValue(OMITTED_REASON, a.omitted_reason)),
      })),
    },
  });
  let payload: string;
  try {
    payload = JSON.stringify(toWire(MailReceivedEventSchema, event));
  } catch (err) {
    if (err instanceof WireJsonError) error(422, 'invalid_payload');
    throw err;
  }
  if (utf8.encode(payload).length > 1024 * 1024) error(422, 'invalid_payload');
  return payload;
}
/** The synthetic connection-test message. Its webhook payload comes from the same buildPayload as
 * real mail; contracts/mail-received-v1 keeps a golden copy of it. */
export function syntheticTestMail(): ParsedMail {
  return {
    subject: 'Mail Hero webhook test',
    text: 'This is a synthetic Mail Hero connection test.',
    html: '',
    from: [{ address: 'synthetic@example.org', name: 'Mail Hero' }],
    to: [],
    cc: [],
    reply_to: [],
    sent_at: null,
    rfc_message_id: null,
    headers: [],
    attachments: [],
    needs_review: false,
    warnings: [],
  };
}
/** The synthetic end-to-end canary message (contracts/ops-v1). Its events also carry `canary`;
 * contracts/mail-received-v1/fixtures/canary_event.json is the golden copy. */
export function syntheticCanaryMail(): ParsedMail {
  return {
    subject: 'Mail Hero canary',
    text: 'This is a synthetic Mail Hero end-to-end canary. It asks for nothing: consumers must not create tasks, messages or reports for it.',
    html: '',
    from: [{ address: 'synthetic@example.org', name: 'Mail Hero' }],
    to: [],
    cc: [],
    reply_to: [],
    sent_at: null,
    rfc_message_id: null,
    headers: [],
    attachments: [],
    needs_review: false,
    warnings: [],
  };
}

/** The core as the gateway uses it: a mail comes in, and the day's reports are asked for. */
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  expect,
  onCall,
  reply,
  streamed,
  waitFor,
  type BindingMock,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { answer } from '@ziyixi/service-test/ai';
import { fakeBackupCopies, type FakeBackupCopies } from '@ziyixi/service-test/storage';
import { mailSummary } from '../worker/ai/mail-summary.ts';

export const CORE = { binding: 'TodofyCore', object: 'inbox-v1' };
const SUBJECT = 'Synthetic water bill';
const TEXT = 'The synthetic water bill of 42 is due on Friday.';
export const SUMMARY = '水费账单 42 元，请在周五前缴纳。';
export const MINUTE = 60_000;

/** Everything the core needs besides the Model Router, all well. */
export interface Neighbours {
  readonly copies: FakeBackupCopies;
  /** The notes application, which keeps a copy of the day's report. */
  readonly notes: BindingMock;
}

export function notesWell({ binding }: ServiceTestContext): BindingMock {
  const notes = binding('NOTES_ARCHIVE');
  onCall(notes).willByDefault(reply({ document_id: '20261222000000-abcdefg', outcome: 'created' }));
  return notes;
}

export function neighbours(context: ServiceTestContext): Neighbours {
  return { copies: fakeBackupCopies(context.binding('BACKUP_COPIES')), notes: notesWell(context) };
}

/** The model answers every request. */
export function modelWell({ mock }: ServiceTestContext) {
  const { generate } = mock('model_router', ModelService);
  onCall(generate).willByDefault(answer(mailSummary, SUMMARY));
  return generate;
}

/** Time passes, and the gateway's cron wakes the core. */
export async function pass(service: RunningService, _set: unknown, ms: number): Promise<void> {
  await service.advanceClock(ms);
  await service.call(CORE, 'wake');
}

interface CoreResult {
  readonly status: number;
  readonly body: string | null;
}

/** When every mail arrived: a mail delivered again is the same to the letter. */
const NOW = new Date().toISOString();
const mailId = (number: number): string => `f8c1e9a0-1a98-4fb8-8ca1-4c0a3e71${String(number).padStart(4, '0')}`;

/** Mail `number` as Mail Hero delivers it (mail.received.v1); its event_id is the idempotency key. */
export function mailEvent(number = 1) {
  const id = mailId(number);
  return {
    type: 'mail.received.v1',
    event_id: id,
    received_at: NOW,
    message: {
      id: id.replace('3e71', '3e72'),
      from: [{ address: 'sender@example.org', name: 'Synthetic Sender' }],
      to: [{ address: 'owner@example.com', name: '' }],
      subject: SUBJECT,
      sent_at: NOW,
      rfc_message_id: 'synthetic@example.org',
      text: TEXT,
      text_truncated: false,
      original_text_bytes: TEXT.length,
      html_omitted: false,
      needs_review: false,
      warnings: [],
      content_policy_version: 'storage-v1',
      attachments_omitted_count: 0,
      attachments: [],
    },
  };
}

/** Mail Hero delivers mail `number`; the gateway passes it on and answers what the core answers. */
export async function deliver(service: RunningService, number = 1): Promise<number> {
  const event = mailEvent(number);
  return ((await service.call(CORE, 'ingest', event.event_id, streamed(JSON.stringify(event)))) as CoreResult).status;
}

export async function mailArrives(service: RunningService): Promise<void> {
  expect(await deliver(service)).toBe(204);
}

/** One rpc of the owner's page. */
export async function ownerAsks(service: RunningService, rpc: string, request: object = {}): Promise<unknown> {
  const answer = await service.call(CORE, 'owner_ui', 'owner@example.com', rpc, JSON.stringify(request), null);
  expect(answer).toHaveProperty('ok');
  return JSON.parse((answer as { ok: string }).ok);
}

/** The owner's page says this of mail `number`. */
export async function becomes(service: RunningService, says: object, number = 1): Promise<Record<string, unknown>> {
  return waitFor(
    async () => {
      const mail = (await ownerAsks(service, 'GetMailEvent', { name: `mailEvents/${mailId(number)}` })) as object;
      expect(mail).toMatchObject(says);
      return mail as Record<string, unknown>;
    },
    { timeout: 15_000 },
  );
}

export async function summedUp(service: RunningService): Promise<void> {
  expect((await becomes(service, { state: 'complete' }))['summary']).toContain(SUMMARY);
}

/** The owner's list, Home's status and a new mail need no model; the log holds nothing of a mail. */
export async function unharmed(service: RunningService): Promise<void> {
  await ownerAsks(service, 'ListMailEvents');
  expect(await service.call(CORE, 'ops_status')).toHaveProperty('ok');
  expect(service.output).not.toMatch(/@|water|水费/u);
}

/** The newsletter asks for one of the day's two reports. */
export async function report(service: RunningService, kind: 'summary' | 'recommendation'): Promise<CoreResult> {
  // The ten picks that are made ahead of time (REPORT_DEFAULT_TOP).
  return (await service.call(CORE, 'newsletter', kind, kind === 'summary' ? '' : 'top=10')) as CoreResult;
}

/** A mail that has had its summary for an hour when the report is made, `ahead` milliseconds from now. */
export async function summaryOfLastNight(service: RunningService, ahead = 0): Promise<void> {
  const at = Math.floor((Date.now() + ahead) / 1000) - 3600;
  await service.sql(
    'DB',
    "INSERT INTO summaries (event_id, created_at, subject, summary, model) VALUES (?, ?, ?, ?, 'synthetic')",
    mailId(9),
    at,
    SUBJECT,
    SUMMARY,
  );
}

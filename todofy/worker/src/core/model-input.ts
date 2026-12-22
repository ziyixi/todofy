/** What the models read of a mail: text from outside that cannot leave the fence worker/ai's declarations put around it. */
import { utf8Cut } from './carryover.ts';
import type { MailEvent } from './contract.ts';

const MARKER = /<<<\s*(?:BEGIN|END)_CONTENT\s*>>>/gi;
const encoder = new TextEncoder();

export const SUMMARY_TEXT_MAX_BYTES = 48 * 1024;

/** The text without the fence's own lines. */
export function fenced(content: string): string {
  return content.replace(MARKER, '[marker removed]');
}

/** Whether the summary step reads only the first SUMMARY_TEXT_MAX_BYTES of the body. */
export function summaryTextCut(event: MailEvent): boolean {
  return encoder.encode(event.text).byteLength > SUMMARY_TEXT_MAX_BYTES;
}

/**
 * What the summary step reads: the body (its first SUMMARY_TEXT_MAX_BYTES, never half a
 * character), or the subject for a body-less mail.
 */
export function summaryContent(event: MailEvent): string {
  if (event.text.trim() === '') return event.subject;
  if (!summaryTextCut(event)) return event.text;
  return utf8Cut(event.text, SUMMARY_TEXT_MAX_BYTES);
}

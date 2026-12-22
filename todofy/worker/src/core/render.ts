/**
 * The summary text of one mail event, and the times the APIs write.
 */
import { utf8Len, type MailEvent } from './contract.ts';
import { SUMMARY_TEXT_MAX_BYTES, summaryTextCut } from './model-input.ts';

export const NO_SUBJECT = '(No subject)';
export const SUBJECT_LABEL = '**SUBJECT: ';

const TAG = /[\t\n\f\r ]#[a-zA-Z0-9]{1,10}[\t\n\f\r ]/g;
const URL_PATTERN =
  // eslint-disable-next-line no-control-regex -- excludes ASCII control characters from matched URL tail
  /(?<![A-Za-z0-9])(?:[Hh][Tt][Tt][Pp][Ss]?:\/\/|(?=[Ww]{3}\.))([A-Za-z0-9._~%:@-]{0,253})[^\x00-\x20\x7f-\u{10ffff}<>"'()[\]]*/gu;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** UTC, whole seconds, `Z` suffix: Go's `time.RFC3339` output. */
export function rfc3339(moment: Date): string {
  return (
    `${String(moment.getUTCFullYear()).padStart(4, '0')}-${pad2(moment.getUTCMonth() + 1)}-${pad2(moment.getUTCDate())}` +
    `T${pad2(moment.getUTCHours())}:${pad2(moment.getUTCMinutes())}:${pad2(moment.getUTCSeconds())}Z`
  );
}

const INCOMPLETE = '正文不完整：';
const LONG = '正文较长：';

/** Whether a line is one of contentNotice's disclosures, which say how the mail was read, never what it says. */
export function isContentNotice(line: string): boolean {
  return line.startsWith(INCOMPLETE) || line.startsWith(LONG);
}

/** Disclosure that Mail Hero cut the body, or that the summary read only its first SUMMARY_TEXT_MAX_BYTES. */
export function contentNotice(event: MailEvent): string {
  const notices: string[] = [];
  if (event.textTruncated) {
    notices.push(
      `${INCOMPLETE}原文 ${String(event.originalTextBytes)} bytes，` +
        `仅收到前 ${utf8Len(event.text)} bytes，摘要可能遗漏尾部内容。`,
    );
  }
  if (summaryTextCut(event)) {
    notices.push(`${LONG}摘要只读取了前 ${SUMMARY_TEXT_MAX_BYTES} bytes，可能遗漏尾部内容。`);
  }
  return notices.join('\n');
}

function linkHost(_match: string, authority: string): string {
  const atIndex = authority.lastIndexOf('@');
  const afterAt = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  const colonIndex = afterAt.indexOf(':');
  const beforeColon = colonIndex === -1 ? afterAt : afterAt.slice(0, colonIndex);
  const host = beforeColon.replace(/^\.+|\.+$/g, '').toLowerCase();
  return host ? `[链接: ${host}]` : '[链接]';
}

/** Strip tag-like tokens, write each link as its host; restate any truncation. */
export function cleanSummary(modelOutput: string, event: MailEvent): string {
  const summary = modelOutput.replace(TAG, ' ').replace(URL_PATTERN, linkHost);
  const notice = contentNotice(event);
  return notice ? `${notice}\n\n${summary}` : summary;
}

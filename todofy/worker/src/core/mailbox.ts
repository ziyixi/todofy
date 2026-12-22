/**
 * Mail's domain rules (docs/mail-api.md): what the Mail entry answers about a mail Todofy keeps.
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { isContentNotice } from './render.ts';

export const BRIEF_SOURCE_CHARS = 600;
export const MAX_BRIEF_CHARS = 60;

const HEADERS = ['**FROM:', '**DATE:', '**RECEIVED:', '**SUBJECT:'] as const;
const RULE = /^([=\-*_])\1{2,}$/;
const LEADING_MARK = /^(?:[-*>]|\d{1,3}[.)])\s+/;
const SENTENCE = /[。！？]|[.!?](?=\s|$)/;
const ENDS = ['。', '！', '？', '.', '!', '?'] as const;

const MAX_CURSOR_AT = 2 ** 52;
const CURSOR_EVENT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const encoder = new TextEncoder();

export interface ItemEtagRow {
  readonly event_id: unknown;
  readonly created_at: unknown;
  readonly subject: unknown;
  readonly task_id: unknown;
  readonly triaged_at: unknown;
}

/** The immutable summary identity and its mutable task/triage link, without reading the full text. */
export async function itemEtag(row: ItemEtagRow): Promise<string> {
  const values = [row.event_id, row.created_at, row.subject, row.task_id, row.triaged_at];
  return await sha256Hex(encoder.encode(JSON.stringify(values)));
}

function base64UrlDecode(token: string): string {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(token)) throw new Error('BAD_REQUEST');
  const standard = token.replace(/-/g, '+').replace(/_/g, '/');
  const pad = standard.length % 4 === 0 ? '' : '='.repeat(4 - (standard.length % 4));
  const binary = atob(standard + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
}

function base64UrlEncode(text: string): string {
  const bytes = encoder.encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_');
}

/** One bounded, opaque keyset cursor; empty starts before the newest row. */
export function pageCursor(token: string): readonly [number, string] {
  if (!token) return [MAX_CURSOR_AT, ''];
  if (token.length > 256) throw new Error('BAD_REQUEST');
  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(token));
    if (!Array.isArray(parsed) || parsed.length !== 2) throw new Error('BAD_REQUEST');
    const [at, eventId] = parsed as [unknown, unknown];
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at >= MAX_CURSOR_AT) {
      throw new Error('BAD_REQUEST');
    }
    if (typeof eventId !== 'string' || !CURSOR_EVENT_ID.test(eventId)) {
      throw new Error('BAD_REQUEST');
    }
    return [at, eventId];
  } catch {
    throw new Error('BAD_REQUEST');
  }
}

export function nextPage(row: { readonly created_at: unknown; readonly event_id: unknown }): string {
  return base64UrlEncode(JSON.stringify([row.created_at, row.event_id]));
}

function isHeading(line: string): boolean {
  const bold =
    line.length > 4 &&
    line.startsWith('**') &&
    line.endsWith('**') &&
    !ENDS.some((end) => line.slice(0, -2).endsWith(end));
  return line.startsWith('#') || bold || (line.length <= 20 && (line.endsWith('：') || line.endsWith(':')));
}

function plain(input: string): string {
  let line = input;
  for (;;) {
    const stripped = line.replace(LEADING_MARK, '');
    if (stripped === line) break;
    line = stripped;
  }
  return line.replaceAll('**', '').replaceAll('__', '').replaceAll('`', '').trim().split(/\s+/).join(' ');
}

/** The one-sentence brief of a summary, or "" when it has none. */
export function briefOf(text: string): string {
  for (const raw of text.slice(0, BRIEF_SOURCE_CHARS).split(/\r?\n/)) {
    const line = raw.trim();
    if (
      !line ||
      isContentNotice(line) ||
      HEADERS.some((header) => line.startsWith(header)) ||
      RULE.test(line) ||
      isHeading(line)
    ) {
      continue;
    }
    const cleaned = plain(line);
    if (!cleaned) continue;
    const end = SENTENCE.exec(cleaned);
    let sentence = end !== null ? cleaned.slice(0, end.index + end[0].length) : cleaned;
    if (sentence.length > MAX_BRIEF_CHARS) {
      sentence = `${sentence.slice(0, MAX_BRIEF_CHARS - 1)}…`;
    }
    return sentence;
  }
  return '';
}

/** The brief of a stored mail: the one its summary step kept, else (none kept, or a content notice, which releases up
 * to December 2026 kept for mail over 48 KiB) the one its summary's head gives. */
export function storedBrief(kept: string, head: string): string {
  return kept && !isContentNotice(kept) ? kept : briefOf(head);
}

export const NO_ACTION = [
  '无需操作',
  '无需处理',
  '无需行动',
  '仅供阅读',
  'No action needed',
  'No action required',
  '无需处理事项',
  '无必办事项',
  '无需立即处理',
  '无需立即操作',
  '无需必须操作',
  '无需必须处理',
  '无需必须办理',
  '无需必须处理的事项',
  '无必须处理事项',
  '无明确待办',
  '无需回复',
] as const;

export const NO_ACTION_TRAILING = '。.!！ ';
export const NO_ACTION_ENDS = '。.!！\n';

const TRAILING_SET = new Set(['。', '.', '!', '！', ' ']);

function rstripTrailing(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_SET.has(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function saysNoAction(text: string, anywhere: boolean): boolean {
  const trimmed = rstripTrailing(text);
  if (NO_ACTION.some((phrase) => trimmed.endsWith(phrase))) return true;
  if (!anywhere) return false;
  for (const phrase of NO_ACTION) {
    for (const end of NO_ACTION_ENDS) {
      if (text.includes(`${phrase}${end}`)) return true;
    }
  }
  return false;
}

export function needsAction(brief: string | null | undefined, summary: string | null | undefined = null): boolean {
  return !(saysNoAction(brief ?? '', false) || saysNoAction(summary ?? '', true));
}

export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

export function checkId(value: string): string {
  if (!ID_PATTERN.test(value) || value.startsWith('tmp-')) {
    throw new Error('BAD_REQUEST');
  }
  return value;
}

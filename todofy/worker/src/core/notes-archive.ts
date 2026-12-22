/**
 * The pure parts of the daily mail report's archive copy (runtime/notes-archive.ts sends it).
 */
import { sha256Hex } from '@ziyixi/backup-kit';

export const FORMAT = 1;
export const CHECK_S = 30 * 60;
export const RETRY_BASE_S = 60;
export const RETRY_MAX_S = 6 * 3600;
export const REFUSED_S = 86_400;
export const NOTE_ID = /^[0-9]{14}-[0-9a-z]{7}$/;
export const OUTCOMES: ReadonlySet<string> = new Set(['created', 'updated', 'unchanged', 'skipped']);
export const CATEGORIES: Readonly<Record<string, string>> = {
  Urgent: '紧急',
  Important: '重要',
  Normal: '一般',
  'Low Priority': '低优先级',
};
export const MAX_MARKDOWN = 190_000;
export const MAX_TITLE = 200;

const ESCAPE = /([\\`*_[\]()<>#|~$=^{}])/g;
const LINE_START = /^(\s*)([-+]|[0-9]+[.)])(?=\s|$)/gm;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const encoder = new TextEncoder();

export interface NotesArchiveState {
  sent: string;
  document_id: string;
  next_at: number;
  attempts: number;
  error: string;
}

export function emptyState(): NotesArchiveState {
  return { sent: '', document_id: '', next_at: 0, attempts: 0, error: '' };
}

const STATE_KEYS = new Set(['sent', 'document_id', 'next_at', 'attempts', 'error']);

export function loadState(doc: unknown): NotesArchiveState {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('notes_archive_state');
  }
  const record = doc as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== STATE_KEYS.size || !keys.every((k) => STATE_KEYS.has(k))) {
    throw new Error('notes_archive_state');
  }
  const { sent, document_id, next_at, attempts, error } = record;
  if (
    typeof sent !== 'string' ||
    typeof document_id !== 'string' ||
    typeof error !== 'string' ||
    typeof next_at !== 'number' ||
    !Number.isInteger(next_at) ||
    typeof attempts !== 'number' ||
    !Number.isInteger(attempts) ||
    attempts < 0
  ) {
    throw new Error('notes_archive_state');
  }
  return { sent, document_id, next_at, attempts, error };
}

export function escapeMarkdown(text: string): string {
  const escaped = text.replace(ESCAPE, '\\$1');
  return escaped.replace(LINE_START, (_m, indent: string, marker: string) => {
    return `${indent}${marker.slice(0, -1)}\\${marker.slice(-1)}`;
  });
}

export function summaryMarkdown(summary: string): string {
  const parts: string[] = [];
  for (const raw of summary.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const zh = CATEGORIES[line];
    if (zh !== undefined) {
      parts.push(`## ${line}（${zh}）`);
    } else {
      parts.push(escapeMarkdown(line));
    }
  }
  return parts.join('\n\n');
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function oneLine(text: unknown): string {
  return textValue(text).trim().split(/\s+/).join(' ');
}

export function recommendationMarkdown(tasks: readonly Record<string, unknown>[]): string {
  const lines = ['## 今日推荐'];
  const sorted = [...tasks].sort((a, b) => Number(a['rank'] ?? 0) - Number(b['rank'] ?? 0));
  for (const task of sorted) {
    const rank = Math.trunc(Number(task['rank'] ?? 0));
    const title = escapeMarkdown(oneLine(task['title'] ?? ''));
    const reason = escapeMarkdown(oneLine(task['reason'] ?? ''));
    lines.push(`${rank}\\. **${title}**${reason ? `：${reason}` : ''}`);
  }
  return lines.join('\n\n');
}

export interface ArchiveDocumentRequest {
  readonly key: string;
  readonly title: string;
  readonly folders: readonly string[];
  readonly markdown: string;
  readonly attributes: Readonly<Record<string, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recommendationTasks(recommendation: unknown, day: string): readonly Record<string, unknown>[] {
  if (!isRecord(recommendation) || recommendation['status'] !== 'ok') return [];
  if (textValue(recommendation['computed_at']).slice(0, 10) !== day) return [];
  if (!Array.isArray(recommendation['tasks']) || recommendation['tasks'].length === 0) return [];
  return recommendation['tasks'].filter(isRecord);
}

function truncateMarkdown(markdown: string): string {
  if (markdown.length <= MAX_MARKDOWN) return markdown;
  const head = markdown.slice(0, MAX_MARKDOWN);
  const cut = head.lastIndexOf('\n\n');
  return `${cut === -1 ? head : head.slice(0, cut)}\n\n（正文过长，此处截断。）`;
}

export function buildArchiveRequest(summary: unknown, recommendation: unknown): ArchiveDocumentRequest | null {
  if (!isRecord(summary) || summary['status'] !== 'ok') return null;
  const day = textValue(summary['computed_at']).slice(0, 10);
  const text = summary['summary'];
  if (!DAY.test(day) || typeof text !== 'string' || text.trim() === '') return null;
  const count = summary['task_count'];
  const modelText = textValue(summary['model']);
  const headerParts = [
    `窗口：${textValue(summary['window_start'])} – ${textValue(summary['window_end'])}`,
    typeof count === 'number' && Number.isInteger(count) ? `邮件 ${count} 封` : '',
    modelText ? `模型 ${escapeMarkdown(modelText)}` : '',
  ].filter(Boolean);
  const parts = [`> ${headerParts.join(' · ')}`, summaryMarkdown(text)];
  const rawAttributes: Record<string, string> = {
    kind: 'daily-report',
    day,
    'mail-count': textValue(count),
    model: modelText,
  };
  const tasks = recommendationTasks(recommendation, day);
  if (tasks.length > 0) {
    parts.push(recommendationMarkdown(tasks));
    rawAttributes['recommended'] = String(tasks.length);
  }
  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawAttributes)) {
    if (v) attributes[k] = v.slice(0, 2000);
  }
  return {
    key: `daily-report:${day}`,
    title: `${day} 邮件日报`.slice(0, MAX_TITLE),
    folders: [day.slice(0, 7)],
    markdown: truncateMarkdown(parts.join('\n\n')),
    attributes,
  };
}

/** Canonical compact JSON with sorted object keys (matches Python's sort_keys=True, separators=(",", ":")). */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(',')}}`;
}

export async function fingerprint(value: ArchiveDocumentRequest): Promise<string> {
  return await sha256Hex(encoder.encode(stableJson([FORMAT, value])));
}

export function retryDelay(attempts: number): number {
  return Math.min(RETRY_MAX_S, RETRY_BASE_S * 2 ** Math.min(Math.max(attempts, 1) - 1, 16));
}

export function answerValid(answer: unknown): answer is { readonly document_id: string; readonly outcome: string } {
  return (
    isRecord(answer) &&
    typeof answer['document_id'] === 'string' &&
    NOTE_ID.test(answer['document_id']) &&
    typeof answer['outcome'] === 'string' &&
    OUTCOMES.has(answer['outcome'])
  );
}

export function refusal(message: string): string {
  for (const code of ['invalid_input', 'daily_limit', 'permission_denied']) {
    if (message.includes(code)) return code;
  }
  return '';
}

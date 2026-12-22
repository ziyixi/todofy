/**
 * The morning brief's carryover (runtime/reports.ts): the mails behind what the last list still has ahead, then older
 * mail that still awaits a decision.
 */
import { RecommendationReportSchema } from '@ziyixi/proto/todofy/report/v1/report_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { ownerDay, type ReportMail } from './report-mail.ts';

export const DAY = 86_400;

export const CARRYOVER_MAX_ROWS = 30;
export const DEFAULT_CARRYOVER_DAYS = 14;
export const MAX_CARRYOVER_DAYS = 14;
export const MAX_CANDIDATES = 2000;
export const CARRYOVER_READ_CHARS = 1024;
export const CARRYOVER_LINE_BYTES = 1024;
export const CARRYOVER_MAX_BYTES = 16 * 1024;
/** Of the rows, how many the last list's dated items may take before the pending mail gets its share. */
export const MAX_AHEAD_ROWS = 15;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

/** Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
export function utf8Cut(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) {
    end -= 1;
  }
  return decoder.decode(bytes.subarray(0, end)).replace(/\uFFFD+$/, '');
}

/** How many days ago a carried mail arrived (N >= 1: it is older than the 24 h window). */
export function carriedDays(now: number, createdAt: number): number {
  return Math.max(Math.floor((now - createdAt) / DAY), 1);
}

export interface CarryoverCandidate {
  readonly event_id: string;
  readonly created_at: number;
}

export interface CarryoverSummaryRow extends CarryoverCandidate {
  readonly summary: string;
}

/**
 * The mails of a stored list's items that fall today or later, in the list's order. A confirmed appointment asks for
 * nothing, so its mail soon stops being pending: without this the next list would have forgotten it before its day.
 */
export function aheadMails(payloadJson: string, now: number): string[] {
  const today = ownerDay(now).slice(0, 10);
  const report = fromWire(RecommendationReportSchema, JSON.parse(payloadJson)).message;
  const ids = report.tasks.filter((task) => (task.day ?? '') >= today).flatMap((task) => task.eventIds);
  return [...new Set(ids)].slice(0, MAX_AHEAD_ROWS);
}

/**
 * Which pending mail the brief carries: at most `cap` event IDs, spread over the days they arrived
 * via round-robin (oldest day first, newest mail within each day first).
 */
export function pickCarried(
  candidates: readonly CarryoverCandidate[],
  now: number,
  cap = CARRYOVER_MAX_ROWS,
): string[] {
  const byDay = new Map<number, [number, string][]>();
  for (const row of candidates) {
    const createdAt = Math.trunc(row.created_at);
    const day = carriedDays(now, createdAt);
    const list = byDay.get(day) ?? [];
    list.push([createdAt, row.event_id]);
    byDay.set(day, list);
  }
  const days = [...byDay.keys()].sort((a, b) => b - a);
  const queues = days.map((day) =>
    (byDay.get(day) ?? []).sort((a, b) => b[0] - a[0] || (b[1] < a[1] ? -1 : b[1] > a[1] ? 1 : 0)),
  );
  const picked: string[] = [];
  while (picked.length < cap && queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) {
      const next = queue.shift();
      if (next !== undefined && picked.length < cap) {
        picked.push(next[1]);
      }
    }
  }
  return picked;
}

/**
 * The carried mails for the picked rows: taken in `order` (pickCarried's priority), each summary cut to
 * CARRYOVER_LINE_BYTES, until CARRYOVER_MAX_BYTES, then newest first.
 */
export function carriedMails(
  rows: readonly CarryoverSummaryRow[],
  order: readonly string[],
  now: number,
): ReportMail[] {
  const byId = new Map<string, CarryoverSummaryRow>();
  for (const row of rows) byId.set(row.event_id, row);
  const kept: ReportMail[] = [];
  let total = 0;
  for (const eventId of order) {
    const row = byId.get(eventId);
    if (row === undefined) continue;
    const createdAt = Math.trunc(row.created_at);
    const summary = utf8Cut(row.summary, CARRYOVER_LINE_BYTES);
    const size = encoder.encode(summary).byteLength + 1;
    if (total + size > CARRYOVER_MAX_BYTES) break;
    total += size;
    kept.push({ event_id: eventId, summary, created_at: createdAt, age_days: carriedDays(now, createdAt) });
  }
  return kept.sort((a, b) => b.created_at - a.created_at);
}

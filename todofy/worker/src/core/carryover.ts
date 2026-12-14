/**
 * The morning brief's carryover (runtime/reports.ts): older mail that still awaits a decision.
 */

export const DAY = 86_400;

export const CARRYOVER_MAX_ROWS = 30;
export const DEFAULT_CARRYOVER_DAYS = 14;
export const MAX_CARRYOVER_DAYS = 14;
export const MAX_CANDIDATES = 2000;
export const CARRYOVER_READ_CHARS = 1024;
export const CARRYOVER_LINE_BYTES = 1024;
export const CARRYOVER_MAX_BYTES = 16 * 1024;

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

/** A carried summary for the recommendation input: `[N 天前] summary` (N >= 1). */
export function carriedLine(summary: string, now: number, createdAt: number): string {
  const text = utf8Cut(summary, CARRYOVER_LINE_BYTES);
  return `[${carriedDays(now, createdAt)} 天前] ${text}`;
}

export interface CarryoverCandidate {
  readonly event_id: string;
  readonly created_at: number;
}

export interface CarryoverSummaryRow extends CarryoverCandidate {
  readonly summary: string;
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
 * The carried input lines for the picked rows: taken in `order` (pickCarried's priority) until
 * CARRYOVER_MAX_BYTES, then newest first.
 */
export function carriedLines(rows: readonly CarryoverSummaryRow[], order: readonly string[], now: number): string[] {
  const byId = new Map<string, CarryoverSummaryRow>();
  for (const row of rows) byId.set(row.event_id, row);
  const kept: [number, string][] = [];
  let total = 0;
  for (const eventId of order) {
    const row = byId.get(eventId);
    if (row === undefined) continue;
    const createdAt = Math.trunc(row.created_at);
    const line = carriedLine(row.summary, now, createdAt);
    const size = encoder.encode(line).byteLength + 1;
    if (total + size > CARRYOVER_MAX_BYTES) break;
    total += size;
    kept.push([createdAt, line]);
  }
  return kept.sort((a, b) => b[0] - a[0]).map(([, line]) => line);
}

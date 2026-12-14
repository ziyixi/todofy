/**
 * Operating metrics: one Analytics Engine data point per pipeline step, and the daily counters.
 */
import { utf8Cut } from './carryover.ts';
import { EventState } from './vocab.ts';

export const Step = {
  SUMMARY: 'summary',
  REPORT: 'report',
  BACKUP: 'backup',
  CANARY: 'canary',
} as const;
export type Step = (typeof Step)[keyof typeof Step];

export const GEMINI_STEPS: ReadonlySet<string> = new Set([Step.SUMMARY, Step.REPORT, Step.CANARY]);
export const MAX_INDEX_BYTES = 96;
export const MAX_BLOB_CHARS = 64;
export const MAX_KEY_CHARS = 96;

export const Key = {
  MAILS_RECEIVED: 'mails_received',
  MAILS_COMPLETED: 'mails_completed',
  MAILS_FAILED: 'mails_failed',
  LATENCY_P50: 'latency_p50_s',
  LATENCY_P90: 'latency_p90_s',
  GEMINI_CALLS: 'gemini_calls',
  TODOIST_CREATES: 'todoist_creates',
  TODOIST_LOOKUPS: 'todoist_lookups',
} as const;
export type Key = (typeof Key)[keyof typeof Key];

export const GEMINI_TOKENS = 'gemini_tokens:';

export const COUNTERS: Readonly<Record<string, Key>> = {
  mails_received: Key.MAILS_RECEIVED,
  mails_completed: Key.MAILS_COMPLETED,
  mails_failed: Key.MAILS_FAILED,
  gemini_calls: Key.GEMINI_CALLS,
  todoist_creates: Key.TODOIST_CREATES,
  todoist_lookups: Key.TODOIST_LOOKUPS,
};

export function tokensKey(model: string): string {
  return utf8Cut(GEMINI_TOKENS + model, MAX_KEY_CHARS);
}

export interface StepPoint {
  readonly step: Step;
  readonly outcome: string;
  readonly code?: string;
  readonly model?: string;
  readonly upstreamMs?: number;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly attempts?: number;
}

export function stepDataPoint(point: StepPoint): AnalyticsEngineDataPoint {
  return {
    indexes: [utf8Cut(point.step, MAX_INDEX_BYTES)],
    blobs: [
      utf8Cut(point.step, MAX_BLOB_CHARS),
      utf8Cut(point.outcome, MAX_BLOB_CHARS),
      utf8Cut(point.code ?? '', MAX_BLOB_CHARS),
      utf8Cut(point.model ?? '', MAX_BLOB_CHARS),
    ],
    doubles: [point.upstreamMs ?? 0, point.tokensIn ?? 0, point.tokensOut ?? 0, point.attempts ?? 0],
  };
}

export function stepCounters(point: StepPoint): Record<string, number> {
  if (!GEMINI_STEPS.has(point.step)) return {};
  const counts: Record<string, number> = {};
  const attempts = point.attempts ?? 0;
  if (attempts > 0) counts[Key.GEMINI_CALLS] = attempts;
  const totalTokens = (point.tokensIn ?? 0) + (point.tokensOut ?? 0);
  if (point.model && totalTokens > 0) counts[tokensKey(point.model)] = totalTokens;
  return counts;
}

export function transitionKeys(fromState: string | null, toState: string): Key[] {
  const keys: Key[] = fromState === null ? [Key.MAILS_RECEIVED] : [];
  if (toState === EventState.COMPLETE) keys.push(Key.MAILS_COMPLETED);
  else if (toState === EventState.FAILED_SUMMARY) keys.push(Key.MAILS_FAILED);
  return keys;
}

export function percentile(ordered: readonly number[], fraction: number): number {
  const index = Math.max(Math.ceil(fraction * ordered.length), 1) - 1;
  return ordered[index] ?? 0;
}

export function dayValues(
  counts: Readonly<Record<string, number>>,
  latencies: readonly number[],
): Record<string, number> {
  const values: Record<string, number> = {};
  for (const [key, value] of Object.entries(counts)) {
    if (value > 0) values[key] = value;
  }
  values[Key.MAILS_RECEIVED] = counts[Key.MAILS_RECEIVED] ?? 0;
  if (latencies.length > 0) {
    const ordered = [...latencies].sort((a, b) => a - b);
    values[Key.LATENCY_P50] = percentile(ordered, 0.5);
    values[Key.LATENCY_P90] = percentile(ordered, 0.9);
  }
  return values;
}

export function dayOf(timestampSeconds: number): string {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 10);
}

export function dayStart(day: string): number {
  return Math.trunc(Date.parse(`${day}T00:00:00Z`) / 1000);
}

export function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function daysFrom(first: string, last: string): string[] {
  const startMs = Date.parse(`${first}T00:00:00Z`);
  const endMs = Date.parse(`${last}T00:00:00Z`);
  const count = Math.round((endMs - startMs) / 86_400_000) + 1;
  if (count <= 0) return [];
  const days: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    days.push(new Date(startMs + offset * 86_400_000).toISOString().slice(0, 10));
  }
  return days;
}

export interface DailyMetricsDay {
  readonly day: string;
  readonly recorded: boolean;
  readonly mails_received: number;
  readonly mails_completed: number;
  readonly mails_failed: number;
  readonly gemini_calls: number;
  readonly todoist_creates: number;
  readonly todoist_lookups: number;
  readonly latency_p50_seconds: number | null;
  readonly latency_p90_seconds: number | null;
  readonly gemini_tokens: Record<string, number>;
}

export function dailySeries(
  rows: Iterable<readonly [string, string, number]>,
  first: string,
  count: number,
): DailyMetricsDay[] {
  const stored = new Map<string, Record<string, number>>();
  for (const [day, key, value] of rows) {
    const bucket = stored.get(day) ?? {};
    bucket[key] = Math.trunc(value);
    stored.set(day, bucket);
  }
  const series: DailyMetricsDay[] = [];
  for (const day of daysFrom(first, shiftDay(first, count - 1))) {
    const values = stored.get(day) ?? {};
    const geminiTokens: Record<string, number> = {};
    for (const key of Object.keys(values).sort()) {
      if (key.startsWith(GEMINI_TOKENS)) {
        geminiTokens[key.slice(GEMINI_TOKENS.length)] = values[key] ?? 0;
      }
    }
    series.push({
      day,
      recorded: Object.keys(values).length > 0,
      mails_received: values[Key.MAILS_RECEIVED] ?? 0,
      mails_completed: values[Key.MAILS_COMPLETED] ?? 0,
      mails_failed: values[Key.MAILS_FAILED] ?? 0,
      gemini_calls: values[Key.GEMINI_CALLS] ?? 0,
      todoist_creates: values[Key.TODOIST_CREATES] ?? 0,
      todoist_lookups: values[Key.TODOIST_LOOKUPS] ?? 0,
      latency_p50_seconds: values[Key.LATENCY_P50] ?? null,
      latency_p90_seconds: values[Key.LATENCY_P90] ?? null,
      gemini_tokens: geminiTokens,
    });
  }
  return series;
}

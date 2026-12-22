/**
 * Daily report rules shared by precompute and the newsletter endpoints.
 */
import { create, type JsonObject } from '@ziyixi/proto/protobuf';
import {
  file_todofy_report_v1_report,
  RecommendationReportSchema,
  RecommendedTaskKind,
  RecommendedTaskKindSchema,
  RecommendedTaskSchema,
  ReportStatus as ProtoReportStatus,
  ReportStatusSchema,
  SummaryReportSchema,
} from '@ziyixi/proto/todofy/report/v1/report_pb';
import { fieldRules, formatMatches, toWire, wireEnum } from '@ziyixi/proto/wire-json';
import type { ReportMail } from './report-mail.ts';

export const DEFAULT_TOP_N = 3;
export const MAX_RESPONSE_BYTES = 128 * 1024;
export const MAX_TOP_N = Math.trunc(fieldRules(RecommendationReportSchema.field.topN).maximum ?? 10);
export const WINDOW_HOURS = Math.trunc(fieldRules(SummaryReportSchema.field.timeWindowHours).maximum ?? 24);
export const EMPTY_WINDOW_SUMMARY =
  fieldRules(SummaryReportSchema.field.summary).cases.find((c) => c.when.includes('empty_window'))?.rules?.allowed[0] ??
  '过去24小时没有新的邮件摘要。';

export const ReportStatus = {
  OK: 'ok',
  EMPTY_WINDOW: 'empty_window',
  MODEL_OUTPUT_INVALID: 'model_output_invalid',
} as const;
export type ReportStatus = (typeof ReportStatus)[keyof typeof ReportStatus];

const STATUS_ENUM = wireEnum(ReportStatusSchema, ProtoReportStatus);
const KIND_ENUM = wireEnum(RecommendedTaskKindSchema, RecommendedTaskKind);
const MAX_EVENT_IDS = Math.trunc(fieldRules(RecommendedTaskSchema.field.eventIds).maxItems);
const INTEGER = /^[+-]?[0-9]+$/;
// eslint-disable-next-line no-control-regex -- intentionally strips ASCII control chars from untrusted model output
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const encoder = new TextEncoder();

export const MAX_SUMMARY_CHARS = 12_000;
export const SUMMARY_TRUNCATED_NOTICE = '\n（列表过长，已截断以适应 newsletter。）';

export interface Recommendation {
  readonly rank: number;
  readonly title: string;
  readonly reason: string;
  readonly kind: RecommendedTaskKind;
  readonly label?: string;
  readonly day?: string;
  readonly startTime?: string;
  readonly eventIds: readonly string[];
  readonly ageDays?: number;
}

export interface ReportStamps {
  readonly computed_at: string;
  readonly window_start: string;
  readonly window_end: string;
}

export interface ReportCounts {
  readonly new_count?: number;
  readonly carryover_count?: number;
}

export function fitSummary(text: string, maxChars = MAX_SUMMARY_CHARS): string | null {
  const cleaned = text.replace(CONTROL, '');
  if (cleaned.trim() === '') return null;
  if (cleaned.length <= maxChars) return cleaned;
  let head = cleaned.slice(0, maxChars - SUMMARY_TRUNCATED_NOTICE.length);
  const cut = head.lastIndexOf('\n');
  if (cut > 0) head = head.slice(0, cut);
  head = head.trimEnd();
  return head.trim() ? head + SUMMARY_TRUNCATED_NOTICE : null;
}

export function parseTopN(value: string | null | undefined): number {
  if (!value) return DEFAULT_TOP_N;
  const parsed = Number(value);
  if (!INTEGER.test(value) || parsed < 1 || parsed > MAX_TOP_N) {
    throw new Error(`top must be 1-${MAX_TOP_N}`);
  }
  return parsed;
}

/** A real calendar day, which the format's digits alone do not promise. */
function isDay(value: string): boolean {
  if (!formatMatches(file_todofy_report_v1_report, 'Day', value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === value;
}

/** The optional parts of an item. A value that is missing or wrong is left out: it never costs the item itself. */
function recommendationDetails(
  record: Record<string, unknown>,
  mails: readonly ReportMail[],
): Omit<Recommendation, 'rank' | 'title' | 'reason'> {
  const text = (key: string): string => (typeof record[key] === 'string' ? record[key].trim() : '');
  const label = text('label');
  const day = text('day');
  const time = text('time');
  const numbers = Array.isArray(record['mails']) ? new Set<unknown>(record['mails']) : new Set<unknown>();
  const sources = mails
    .filter(
      (mail, index) => numbers.has(index + 1) && formatMatches(file_todofy_report_v1_report, 'EventId', mail.event_id),
    )
    .slice(0, MAX_EVENT_IDS);
  const dated = isDay(day);
  return {
    kind: KIND_ENUM.value(text('kind')) ?? RecommendedTaskKind.UNSPECIFIED,
    ...(formatMatches(file_todofy_report_v1_report, 'Label', label) ? { label } : {}),
    ...(dated ? { day } : {}),
    ...(dated && formatMatches(file_todofy_report_v1_report, 'TimeOfDay', time) ? { startTime: time } : {}),
    eventIds: sources.map((mail) => mail.event_id),
    ...(sources.length > 0 ? { ageDays: Math.min(...sources.map((mail) => mail.age_days)) } : {}),
  };
}

function parseSingleRecommendation(item: unknown, topN: number, mails: readonly ReportMail[]): Recommendation | null {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  const { rank, title, reason } = record;
  if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 1 || rank > topN) return null;
  if (typeof title !== 'string' || typeof reason !== 'string') return null;
  if (!formatMatches(file_todofy_report_v1_report, 'Title', title)) return null;
  if (!formatMatches(file_todofy_report_v1_report, 'Reason', reason)) return null;
  return { rank, title, reason, ...recommendationDetails(record, mails) };
}

export function parseRecommendations(
  modelOutput: string,
  topN: number,
  mails: readonly ReportMail[] = [],
): Recommendation[] | null {
  let raw = modelOutput.trim();
  if (raw.startsWith('```json')) raw = raw.slice('```json'.length);
  else if (raw.startsWith('```')) raw = raw.slice('```'.length);
  if (raw.endsWith('```')) raw = raw.slice(0, -'```'.length);
  raw = raw.trim();
  let items: unknown;
  try {
    items = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(items) || items.length > topN) return null;
  const recommendations: Recommendation[] = [];
  const seenRanks = new Set<number>();
  for (const item of items) {
    const rec = parseSingleRecommendation(item, topN, mails);
    if (rec === null || seenRanks.has(rec.rank)) return null;
    seenRanks.add(rec.rank);
    recommendations.push(rec);
  }
  return recommendations.sort((a, b) => a.rank - b.rank);
}

function toProtoStatus(status: string): ProtoReportStatus {
  const member = STATUS_ENUM.value(status);
  if (member === undefined) throw new Error('not a report status');
  return member;
}

export function summaryReport(input: {
  readonly summary: string;
  readonly taskCount: number;
  readonly status: string;
  readonly model: string;
  readonly stamps: ReportStamps;
}): JsonObject {
  return toWire(
    SummaryReportSchema,
    create(SummaryReportSchema, {
      summary: input.summary,
      taskCount: input.taskCount,
      timeWindowHours: WINDOW_HOURS,
      status: toProtoStatus(input.status),
      model: input.model,
      computedAt: input.stamps.computed_at,
      windowStart: input.stamps.window_start,
      windowEnd: input.stamps.window_end,
    }),
  );
}

export function recommendationReport(input: {
  readonly tasks: readonly Recommendation[];
  readonly taskCount: number;
  readonly status: string;
  readonly model: string;
  readonly topN: number;
  readonly stamps: ReportStamps;
  readonly counts?: ReportCounts;
}): JsonObject {
  const counts = input.counts ?? {};
  return toWire(
    RecommendationReportSchema,
    create(RecommendationReportSchema, {
      tasks: input.tasks.map((task) => create(RecommendedTaskSchema, { ...task, eventIds: [...task.eventIds] })),
      model: input.model,
      taskCount: input.taskCount,
      status: toProtoStatus(input.status),
      topN: input.topN,
      computedAt: input.stamps.computed_at,
      windowStart: input.stamps.window_start,
      windowEnd: input.stamps.window_end,
      ...(counts.new_count === undefined ? {} : { newCount: counts.new_count }),
      ...(counts.carryover_count === undefined ? {} : { carryoverCount: counts.carryover_count }),
    }),
  );
}

export function recommendationFromAnswer(input: {
  readonly text: string;
  /** The mails the prompt showed, in its order: the answer names them by number. */
  readonly mails: readonly ReportMail[];
  readonly model: string;
  readonly topN: number;
  readonly stamps: ReportStamps;
  readonly counts: ReportCounts;
  readonly maxBytes?: number;
}): JsonObject {
  const maxBytes = input.maxBytes ?? MAX_RESPONSE_BYTES;
  const recommendations = parseRecommendations(input.text, input.topN, input.mails);
  if (recommendations !== null) {
    const report = recommendationReport({
      tasks: recommendations,
      taskCount: input.mails.length,
      status: ReportStatus.OK,
      model: input.model,
      topN: input.topN,
      stamps: input.stamps,
      counts: input.counts,
    });
    if (encoder.encode(JSON.stringify(report)).byteLength <= maxBytes) return report;
  }
  return recommendationReport({
    tasks: [],
    taskCount: input.mails.length,
    status: ReportStatus.MODEL_OUTPUT_INVALID,
    model: input.model,
    topN: input.topN,
    stamps: input.stamps,
    counts: input.counts,
  });
}

export function recommendationResponseSchema(topN: number): Record<string, unknown> {
  return {
    type: 'array',
    maxItems: topN,
    items: {
      type: 'object',
      properties: {
        rank: { type: 'integer' },
        kind: { type: 'string', enum: KIND_ENUM.names },
        title: { type: 'string' },
        label: { type: 'string' },
        reason: { type: 'string' },
        day: { type: 'string' },
        time: { type: 'string' },
        mails: { type: 'array', items: { type: 'integer' } },
      },
      required: ['rank', 'kind', 'title', 'label', 'reason', 'day', 'time', 'mails'],
      additionalProperties: false,
    },
  };
}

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
import type { OutputOf } from '@ziyixi/ai-kit';
import type { dailyPicks } from '../../ai/daily-picks.ts';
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
/** An older mail counts as this old: readers only ask whether an item is new. */
const MAX_AGE_DAYS = Math.trunc(fieldRules(RecommendedTaskSchema.field.ageDays).maximum ?? 14);
const INTEGER = /^[+-]?[0-9]+$/;
// eslint-disable-next-line no-control-regex -- intentionally strips ASCII control chars from untrusted model output
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const encoder = new TextEncoder();

export const MAX_SUMMARY_CHARS = 12_000;
export const SUMMARY_TRUNCATED_NOTICE = '\n（列表过长，已截断以适应 newsletter。）';

/** One item as the model writes it. */
export type DailyPick = OutputOf<typeof dailyPicks>[number];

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

/** The optional parts of an item. A value that is wrong is left out: it never costs the item itself. */
function recommendationDetails(
  pick: DailyPick,
  mails: readonly ReportMail[],
): Omit<Recommendation, 'rank' | 'title' | 'reason'> {
  const [label, day, time] = [pick.label.trim(), pick.day.trim(), pick.time.trim()];
  const numbers = new Set(pick.mails);
  const sources = mails
    .filter(
      (mail, index) => numbers.has(index + 1) && formatMatches(file_todofy_report_v1_report, 'EventId', mail.event_id),
    )
    .slice(0, MAX_EVENT_IDS);
  const dated = isDay(day);
  return {
    kind: KIND_ENUM.value(pick.kind) ?? RecommendedTaskKind.UNSPECIFIED,
    ...(formatMatches(file_todofy_report_v1_report, 'Label', label) ? { label } : {}),
    ...(dated ? { day } : {}),
    ...(dated && formatMatches(file_todofy_report_v1_report, 'TimeOfDay', time) ? { startTime: time } : {}),
    eventIds: sources.map((mail) => mail.event_id),
    ...(sources.length > 0 ? { ageDays: Math.min(MAX_AGE_DAYS, ...sources.map((mail) => mail.age_days)) } : {}),
  };
}

/** The items in rank order, or null when one has no place in the report. The declaration has checked their shape. */
export function readRecommendations(
  picks: readonly DailyPick[],
  topN: number,
  mails: readonly ReportMail[] = [],
): Recommendation[] | null {
  const valid = picks.every(
    ({ rank, title, reason }) =>
      rank >= 1 &&
      rank <= topN &&
      formatMatches(file_todofy_report_v1_report, 'Title', title) &&
      formatMatches(file_todofy_report_v1_report, 'Reason', reason),
  );
  if (!valid || new Set(picks.map(({ rank }) => rank)).size !== picks.length) return null;
  return picks
    .map((pick) => ({
      rank: pick.rank,
      title: pick.title,
      reason: pick.reason,
      ...recommendationDetails(pick, mails),
    }))
    .sort((a, b) => a.rank - b.rank);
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
  readonly picks: readonly DailyPick[];
  /** The mails the prompt showed, in its order: the answer names them by number. */
  readonly mails: readonly ReportMail[];
  readonly model: string;
  readonly topN: number;
  readonly stamps: ReportStamps;
  readonly counts: ReportCounts;
  readonly maxBytes?: number;
}): JsonObject {
  const maxBytes = input.maxBytes ?? MAX_RESPONSE_BYTES;
  const recommendations = readRecommendations(input.picks, input.topN, input.mails);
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

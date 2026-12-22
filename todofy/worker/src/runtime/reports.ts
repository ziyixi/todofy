/**
 * Daily summary and recommendation reports for the newsletter.
 */
import type { JsonObject } from '@ziyixi/proto/protobuf';
import { dailyPicks } from '../../ai/daily-picks.ts';
import { dailySummary } from '../../ai/daily-summary.ts';
import { ApiError } from '../core/api-errors.ts';
import { DAY, HOUR, MINUTE, REPORT_ON_DEMAND_BUDGET } from '../core/backoff.ts';
import * as carry from '../core/carryover.ts';
import { Step, type StepPoint } from '../core/metrics.ts';
import { fenced } from '../core/model-input.ts';
import { rfc3339 } from '../core/render.ts';
import { recommendInput, summaryInput, type ReportMail } from '../core/report-mail.ts';
import {
  EMPTY_WINDOW_SUMMARY,
  fitSummary,
  MAX_RESPONSE_BYTES,
  MAX_TOP_N,
  parseTopN,
  recommendationFromAnswer,
  recommendationReport,
  ReportStatus,
  summaryReport,
  WINDOW_HOURS,
  type DailyPick,
  type ReportCounts,
  type ReportStamps,
} from '../core/report-schema.ts';
import * as sql from '../core/sql/reports.ts';
import { flag, integer, reportDefaultTop, variable, type Env } from '../env.ts';
import { failed, ok, type Result } from './http.ts';
import { geminiPoint } from './metrics.ts';
import { fallbackModels, getModelSettings } from './model-settings.ts';
import { generate, reservation } from './model.ts';
import { asStr, errorName, nowMs } from './util.ts';

export const SUMMARY = 'summary';
export const RECOMMENDATION = 'recommendation';
export const DEFAULT_PRECOMPUTE_UTC = '12:45';
export const RETRY_DELAY = 10 * MINUTE;
export const SERVABLE: ReadonlySet<string> = new Set([ReportStatus.OK, ReportStatus.EMPTY_WINDOW]);
export const LOCKOUT_FAILURES = 20;
export const MAX_WINDOW_SUMMARIES = 1000;

export class ReportError extends Error {
  readonly status: number;
  readonly code: ApiError;

  constructor(status: number, code: ApiError) {
    super(code);
    this.name = 'ReportError';
    this.status = status;
    this.code = code;
  }
}

export class TokenBudgetError extends ReportError {
  constructor() {
    super(503, ApiError.UNAVAILABLE);
    this.name = 'TokenBudgetError';
  }
}

export interface ReportCoordinator {
  takeReportSlot(now: number): boolean;
  reportFailures(kind: string, topN: number, day: string): number;
  countReportFailure(kind: string, topN: number, day: string): void;
  reserveTokens(tokens: number, now: number, limit?: number | null): boolean;
  settleTokens(reserved: number, used: number, now: number): void;
  recordStep(point: StepPoint, now: number): void;
  computeReport(kind: string, topN: number, now: number): Promise<readonly [number, JsonObject | ApiError]>;
}

export function failureHour(timestampSeconds: number): string {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 13);
}

export function reportError(status: number, code: ApiError, now: number): Result {
  return failed(status, code, status === 429 ? HOUR - (now % HOUR) : null);
}

function stamp(timestampSeconds: number): string {
  return rfc3339(new Date(timestampSeconds * 1000));
}

function logReport(kind: string, topN: number, code: string): void {
  console.log(JSON.stringify({ report: kind, top_n: topN, code }));
}

function precomputeOffset(value: string): number | null {
  if (value === 'off') return null;
  const colon = value.indexOf(':');
  const hours = colon === -1 ? value : value.slice(0, colon);
  const minutes = colon === -1 ? '' : value.slice(colon + 1);
  if (/^[0-9]+$/.test(hours) && /^[0-9]+$/.test(minutes) && Number(hours) < 24 && Number(minutes) < 60) {
    return Number(hours) * HOUR + Number(minutes) * MINUTE;
  }
  return precomputeOffset(DEFAULT_PRECOMPUTE_UTC);
}

/** The mails of what the last list still has ahead; a list that cannot be read costs only this part. */
async function mailsAhead(env: Env, topN: number, now: number): Promise<string[]> {
  try {
    const last = await env.DB.prepare(sql.LAST_LIST.sql).bind(topN).first<{ payload_json: string }>();
    return last === null ? [] : carry.aheadMails(last.payload_json, now);
  } catch (error) {
    console.log(JSON.stringify({ report: RECOMMENDATION, ahead: 'failed', error: errorName(error) }));
    return [];
  }
}

/** The older mails of a list. A repeated attempt (`retry`) reads only those behind dated items, to ask for less. */
export async function carryoverMails(input: {
  readonly env: Env;
  readonly topN: number;
  readonly windowStart: number;
  readonly now: number;
  readonly retry: boolean;
}): Promise<ReportMail[]> {
  const { env, topN, windowStart, now, retry } = input;
  const days = Math.min(integer(env, 'REPORT_CARRYOVER_DAYS', carry.DEFAULT_CARRYOVER_DAYS), carry.MAX_CARRYOVER_DAYS);
  if (days <= 0) return [];
  try {
    const ahead = await mailsAhead(env, topN, now);
    const candidates = retry
      ? []
      : (
          await env.DB.prepare(sql.CARRYOVER_CANDIDATES.sql)
            .bind(now - days * DAY, windowStart, carry.MAX_CANDIDATES)
            .all<carry.CarryoverCandidate>()
        ).results;
    const order = [...new Set([...ahead, ...carry.pickCarried(candidates, now)])].slice(0, carry.CARRYOVER_MAX_ROWS);
    if (order.length === 0) {
      console.log(JSON.stringify({ report: RECOMMENDATION, carryover: 0 }));
      return [];
    }
    const ids = [...order, ...Array<string>(carry.CARRYOVER_MAX_ROWS - order.length).fill('')];
    const rows = await env.DB.prepare(sql.CARRYOVER_SUMMARIES.sql)
      .bind(carry.CARRYOVER_READ_CHARS, ...ids, windowStart)
      .all<carry.CarryoverSummaryRow>();
    const carried = carry.carriedMails(rows.results, order, now);
    console.log(JSON.stringify({ report: RECOMMENDATION, carryover: carried.length, ahead: ahead.length }));
    return carried;
  } catch (error) {
    console.log(JSON.stringify({ report: RECOMMENDATION, carryover: 'failed', error: errorName(error) }));
    return [];
  }
}

/** The summary's text, or the recommendation's items. */
type ReportAnswer = string | readonly DailyPick[];

async function generateReport(input: {
  readonly env: Env;
  readonly coordinator: ReportCoordinator;
  readonly kind: string;
  readonly topN: number;
  readonly mails: readonly ReportMail[];
  readonly now: number;
  readonly budgetMs: number;
  readonly carryover: boolean;
}): Promise<readonly [ReportAnswer, string]> {
  const { env, coordinator, kind, topN, mails, now, budgetMs, carryover } = input;
  const summaryVars = { content: fenced(summaryInput(mails)) };
  const picksVars = { topN, carryover, content: fenced(recommendInput(mails, now)) };
  const reserved = kind === SUMMARY ? reservation(dailySummary, summaryVars) : reservation(dailyPicks, picksVars);
  if (!coordinator.reserveTokens(reserved, now)) {
    logReport(kind, topN, 'llm_budget_exhausted');
    throw new TokenBudgetError();
  }
  let used = reserved;
  const started = nowMs();
  let result;
  try {
    const selected = (await getModelSettings(env)).reportModel;
    const choice = { model: selected, fallbackModels: fallbackModels(selected, true), budgetMs };
    result =
      kind === SUMMARY
        ? await generate(env, dailySummary, { ...choice, vars: summaryVars })
        : await generate(env, dailyPicks, { ...choice, vars: picksVars });
    used = result.usageAvailable ? result.tokens : reserved;
  } finally {
    coordinator.settleTokens(reserved, used, now);
  }
  coordinator.recordStep(geminiPoint(Step.REPORT, result, nowMs() - started), now);
  if (result.output === null) {
    logReport(kind, topN, result.code ?? '');
    throw new ReportError(503, ApiError.UNAVAILABLE);
  }
  return [result.output, result.model];
}

function buildReportPayload(input: {
  readonly kind: string;
  readonly topN: number;
  readonly answer: ReportAnswer | null;
  readonly mails: readonly ReportMail[];
  readonly model: string;
  readonly stamps: ReportStamps;
  readonly counts: ReportCounts;
}): JsonObject {
  const { kind, topN, answer, mails, model, stamps, counts } = input;
  if (answer === null) {
    return kind === SUMMARY
      ? summaryReport({ summary: EMPTY_WINDOW_SUMMARY, taskCount: 0, status: ReportStatus.EMPTY_WINDOW, model, stamps })
      : recommendationReport({
          tasks: [],
          taskCount: 0,
          status: ReportStatus.EMPTY_WINDOW,
          model,
          topN,
          stamps,
          counts,
        });
  }
  if (typeof answer === 'string') {
    const fitted = fitSummary(answer);
    if (fitted === null) {
      logReport(kind, topN, 'model_output_invalid');
      throw new ReportError(503, ApiError.UNAVAILABLE);
    }
    if (fitted !== answer) logReport(kind, topN, 'summary_fitted');
    return summaryReport({ summary: fitted, taskCount: mails.length, status: ReportStatus.OK, model, stamps });
  }
  const payload = recommendationFromAnswer({
    picks: answer,
    mails,
    model,
    topN,
    stamps,
    counts,
    maxBytes: MAX_RESPONSE_BYTES,
  });
  if (payload['status'] === ReportStatus.MODEL_OUTPUT_INVALID) {
    logReport(RECOMMENDATION, topN, 'model_output_invalid');
  }
  return payload;
}

export async function computeReport(input: {
  readonly env: Env;
  readonly coordinator: ReportCoordinator;
  readonly kind: string;
  readonly topN: number;
  readonly now: number;
  readonly budgetMs: number;
}): Promise<JsonObject> {
  const { env, coordinator, kind, now, budgetMs } = input;
  const topN = kind === SUMMARY ? 0 : input.topN;
  if (!coordinator.takeReportSlot(now)) throw new ReportError(429, ApiError.RATE_LIMITED);
  const start = now - WINDOW_HOURS * HOUR;
  const windowRows = (
    await env.DB.prepare(sql.REPORT_WINDOW.sql).bind(start, now, MAX_WINDOW_SUMMARIES).all<carry.CarryoverSummaryRow>()
  ).results;
  const fresh = windowRows.map((row): ReportMail => ({ ...row, age_days: 0 }));
  const stamps: ReportStamps = { computed_at: stamp(now), window_start: stamp(start), window_end: stamp(now) };
  let carried: ReportMail[] = [];
  if (kind === RECOMMENDATION) {
    const retry = coordinator.reportFailures(kind, topN, stamps.computed_at.slice(0, 10)) > 0;
    carried = await carryoverMails({ env, topN, windowStart: start, now, retry });
  }
  let answer: ReportAnswer | null = null;
  let modelName = '';
  if (fresh.length > 0 || carried.length > 0) {
    try {
      [answer, modelName] = await generateReport({
        env,
        coordinator,
        kind,
        topN,
        mails: [...fresh, ...carried],
        now,
        budgetMs,
        carryover: carried.length > 0,
      });
    } catch (error) {
      if (!(error instanceof TokenBudgetError) || carried.length === 0) throw error;
      logReport(kind, topN, 'carryover_dropped');
      carried = [];
      if (fresh.length > 0) {
        [answer, modelName] = await generateReport({
          env,
          coordinator,
          kind,
          topN,
          mails: fresh,
          now,
          budgetMs,
          carryover: false,
        });
      }
    }
  }
  const mails = [...fresh, ...carried];
  const payload = buildReportPayload({
    kind,
    topN,
    answer,
    mails,
    model: modelName,
    stamps,
    counts: { new_count: fresh.length, carryover_count: carried.length },
  });
  await env.DB.prepare(sql.STORE_REPORT.sql)
    .bind(
      kind,
      topN,
      stamps.computed_at.slice(0, 10),
      asStr(payload['status']),
      JSON.stringify(payload),
      modelName,
      mails.length,
      start,
      now,
      now,
    )
    .run();
  return payload;
}

export async function tickReports(env: Env, coordinator: ReportCoordinator, now: number): Promise<number> {
  const offset = precomputeOffset(variable(env, 'REPORT_PRECOMPUTE_UTC', DEFAULT_PRECOMPUTE_UTC));
  if (offset === null) return now + DAY;
  const due = now - (now % DAY) + offset;
  if (now < due) return due;
  const day = stamp(now).slice(0, 10);
  const todo: [number, string, number][] = [];
  for (const [kind, topN] of [
    [SUMMARY, 0],
    [RECOMMENDATION, reportDefaultTop(env)],
  ] as const) {
    const row = await env.DB.prepare(sql.LATEST_REPORT.sql)
      .bind(kind, topN)
      .first<{ computed_at: number; status: string }>();
    if (row !== null && row.computed_at >= due && SERVABLE.has(row.status)) continue;
    const failures = coordinator.reportFailures(kind, topN, day);
    if (failures < (kind === SUMMARY ? dailySummary : dailyPicks).attempts.content) todo.push([failures, kind, topN]);
  }
  if (todo.length === 0) return due + DAY;
  todo.sort((a, b) => a[0] - b[0]);
  const chosen = todo[0];
  if (chosen === undefined) return due + DAY;
  const [, kind, topN] = chosen;
  let payload: JsonObject;
  try {
    payload = await computeReport({
      env,
      coordinator,
      kind,
      topN,
      now,
      budgetMs: REPORT_ON_DEMAND_BUDGET * 1000,
    });
  } catch (error) {
    if (error instanceof ReportError) {
      logReport(kind, topN, error.code);
      coordinator.countReportFailure(kind, topN, day);
      return now + RETRY_DELAY;
    }
    throw error;
  }
  if (!SERVABLE.has(asStr(payload['status']))) {
    coordinator.countReportFailure(kind, topN, day);
    return now + RETRY_DELAY;
  }
  return now + 1;
}

export function lastPrecompute(env: Env, now: number): number {
  const offset = precomputeOffset(variable(env, 'REPORT_PRECOMPUTE_UTC', DEFAULT_PRECOMPUTE_UTC));
  if (offset === null) return now - DAY;
  const due = now - (now % DAY) + offset;
  return now >= due ? due : due - DAY;
}

export async function serveReport(
  env: Env,
  coordinator: ReportCoordinator,
  kind: string,
  query: string,
): Promise<Result> {
  let topN = 0;
  if (kind === RECOMMENDATION) {
    const params = new URLSearchParams(query);
    try {
      topN = parseTopN(params.get('top'));
    } catch {
      return failed(400, ApiError.INVALID_REQUEST);
    }
  }
  const now = Math.floor(nowMs() / 1000);
  const row = await env.DB.prepare(sql.LATEST_REPORT.sql)
    .bind(kind, topN)
    .first<{ payload_json: string; status: string; computed_at: number }>();
  if (row !== null && row.computed_at >= lastPrecompute(env, now) && SERVABLE.has(row.status)) {
    return ok(JSON.parse(row.payload_json));
  }
  if (flag(env, 'MAINTENANCE_MODE')) return failed(503, ApiError.MAINTENANCE);
  const [status, result] = await coordinator.computeReport(kind, topN, now);
  if (status !== 200) return reportError(status, result as ApiError, now);
  const report = result as JsonObject;
  if (!SERVABLE.has(asStr(report['status']))) return failed(503, ApiError.UNAVAILABLE);
  return ok(report);
}

export async function countAuthFailure(db: D1Database, now: number): Promise<Result> {
  const hour = failureHour(now);
  const failures = await db.prepare(sql.AUTH_FAILURES_HOUR.sql).bind(hour).first<{ count: number }>();
  if (failures !== null && failures.count >= LOCKOUT_FAILURES) {
    return reportError(429, ApiError.RATE_LIMITED, now);
  }
  await db.prepare(sql.COUNT_AUTH_FAILURE.sql).bind(hour).run();
  return failed(401, ApiError.UNAUTHORIZED);
}

export async function latestReports(db: D1Database): Promise<{ summary: unknown; recommendations: unknown[] }> {
  const keys: [string, number][] = [[SUMMARY, 0]];
  for (let topN = 1; topN <= MAX_TOP_N; topN += 1) keys.push([RECOMMENDATION, topN]);
  const results = await db.batch<{ payload_json: string }>(
    keys.map(([kind, topN]) => db.prepare(sql.LATEST_REPORT.sql).bind(kind, topN)),
  );
  const stored: unknown[] = results.map((res): unknown =>
    res.results[0] ? (JSON.parse(res.results[0].payload_json) as unknown) : null,
  );
  return {
    summary: stored[0] ?? null,
    recommendations: stored.slice(1).filter((report) => report !== null),
  };
}

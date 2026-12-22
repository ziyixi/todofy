/**
 * The owner API's read-only views of the pipeline (api.ts): GetServiceStatus (the pipeline's state, today's counts, the
 * classifier and Claude's month), GetLabelReport (the last 7 days per label) and SummarizeMail (overview.ts, with the
 * neighbours' counts of today).
 */
import type { SummarizeMailRequest, SummarizeMailResponse } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import {
  LabelCountSchema,
  LabelReportSchema,
  ServiceStatus_AuthState,
  ServiceStatusSchema,
  type ServiceStatus,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import type { ApiContext } from './api.ts';
import { CLASSIFICATION_PROVIDERS, classificationModels } from './api-settings.ts';
import { CLASSIFICATION_EFFORT, CLAUDE_MODEL, classifierEffort, classifierModel } from './classifier-config.ts';
import { DAY } from './limits.ts';
import { labelName, MODES } from './model.ts';
import { neighbourCounts } from './neighbours.ts';
import { mailSummary } from './overview.ts';
import { priorityStartedAt } from './priority.ts';
import { authState, writeScope, type AuthState } from './session.ts';
import { bad } from './reasons.ts';
import { effectiveMode, readSettings, type SettingsValue } from './settings.ts';
import { CLAUDE_MONTHLY_LIMIT_MICROS, utcDay, type Store } from './store.ts';
import { unreadProgress } from './unread.ts';

const AUTH_STATES: Readonly<Record<AuthState, ServiceStatus_AuthState>> = {
  not_configured: ServiceStatus_AuthState.NOT_CONFIGURED,
  failed: ServiceStatus_AuthState.FAILED,
  ok: ServiceStatus_AuthState.OK,
  unknown: ServiceStatus_AuthState.OK,
};

/** Whether a time read from meta was ever recorded (a positive, finite epoch). */
function recorded(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0;
}

/** The selected classifier: its model and effort, whether Model Router has it configured, its last error and success. */
function classifierStatus(store: Store, settings: SettingsValue, configured: boolean, nextBatch: number) {
  const provider = settings.classificationProvider;
  const lastSuccess = Number(store.getMeta(`${provider}_last_success_at`) ?? 0);
  return {
    provider: CLASSIFICATION_PROVIDERS[provider],
    model: classifierModel(settings),
    effort: classifierEffort(settings),
    configured,
    classificationIntervalMinutes: settings.classificationIntervalMinutes,
    lastErrorCode: store.getMeta(`${provider}_error`) ?? (configured ? '' : `${provider}_not_configured`),
    ...(recorded(nextBatch) ? { nextBatchTime: timestampFromMs(nextBatch) } : {}),
    ...(recorded(lastSuccess) ? { lastSuccessTime: timestampFromMs(lastSuccess) } : {}),
  };
}

/** Claude's month: its spend against the app's limit, its tokens, its last request and, while selected, its next batch. */
function claudeMonth(store: Store, month: string, claudeNext: number | null) {
  const claude = store.claudeUsage(month);
  const lastRequest = Number(store.getMeta('claude_last_request_at') ?? 0);
  return {
    model: CLAUDE_MODEL,
    effort: CLASSIFICATION_EFFORT,
    month,
    limitUsd: CLAUDE_MONTHLY_LIMIT_MICROS / 1_000_000,
    spentUsd: claude.cost_micros / 1_000_000,
    inputTokens: claude.input_tokens,
    outputTokens: claude.output_tokens,
    cacheWriteTokens: claude.cache_write_tokens,
    cacheReadTokens: claude.cache_read_tokens,
    ...(claude.thinking_tokens === null ? {} : { thinkingTokens: claude.thinking_tokens }),
    ...(lastRequest > 0 ? { lastRequestTime: timestampFromMs(lastRequest) } : {}),
    ...(claudeNext === null ? {} : { nextBatchTime: timestampFromMs(claudeNext) }),
  };
}

/** GetServiceStatus. */
export async function serviceStatus(ctx: ApiContext): Promise<ServiceStatus> {
  const { store } = ctx;
  const settings = readSettings(store);
  const day = utcDay(ctx.now);
  const usage = store.usage(day);
  const auth = authState(store, ctx.env);
  const lastSync = Number(store.getMeta('last_sync_at') ?? '');
  const alarm = await ctx.alarmAt();
  const pending = store.count(`SELECT count(*) AS n FROM pending WHERE not_before <= ?`, ctx.now);
  const deferred = store.count(`SELECT count(*) AS n FROM pending WHERE not_before > ?`, ctx.now);
  const month = day.slice(0, 7);
  const nextBatch = Number(store.getMeta('next_model_at') ?? 0);
  const claude = claudeMonth(
    store,
    month,
    settings.classificationProvider === 'claude' && recorded(nextBatch) ? nextBatch : null,
  );
  const choices = await classificationModels(ctx.env).catch(() => []);
  const connections = new Set(choices.filter((item) => item.configured).map((item) => item.id));
  const model = classifierModel(settings);
  return create(ServiceStatusSchema, {
    name: 'serviceStatus',
    prioritiesInitialized: priorityStartedAt(store) > 0,
    unreadClassification: unreadProgress(store, ctx.now),
    effectiveMode: MODES[effectiveMode(settings, ctx.ceiling)],
    authState: AUTH_STATES[auth],
    writeScope: writeScope(store),
    ...(recorded(lastSync) ? { lastSyncTime: timestampFromMs(lastSync) } : {}),
    ...(alarm === null ? {} : { nextAlarmTime: timestampFromMs(alarm) }),
    pendingCount: pending,
    deferredCount: deferred,
    reviewCount: store.count(`SELECT count(*) AS n FROM review WHERE state = 'pending'`),
    decidedTodayCount: usage.decided,
    appliedTodayCount: usage.applied,
    ...(usage.applied >= settings.dailyWriteLimit
      ? { gmailWriteResumeTime: timestampFromMs(Math.floor(ctx.now / DAY) * DAY + DAY) }
      : {}),
    unsureTodayCount: usage.unsure,
    gmailCallTodayCount: usage.gmail_calls,
    decisionModel: model,
    classifier: classifierStatus(store, settings, connections.has(model), nextBatch),
    claudeBudget: {
      ...claude,
      lastErrorCode: store.getMeta('claude_error') ?? (connections.has(CLAUDE_MODEL) ? '' : 'claude_not_configured'),
      providerLimitReached: store.getMeta('claude_limited_month') === month,
    },
    recentErrorCodes: store.errors(),
    build: ctx.build,
  });
}

/** The caller's midnight is at most a day and a daylight saving hour ago; more than two is a wrong clock. */
const DAY_START_MAX_MS = 2 * DAY;
/** 28 local days fit in 29 whole ones; the days before today, for a caller that does not name the first. */
const SENDERS_MAX_MS = 29 * DAY;
const DAYS_BEFORE_MS = 27 * DAY;

/** SummarizeMail: the overview, with Mail Hero's and Todofy's counts of the caller's day when they answer. */
export async function summarizeMail(request: SummarizeMailRequest, ctx: ApiContext): Promise<SummarizeMailResponse> {
  const start = request.dayStartTime;
  const ago = start === undefined ? NaN : ctx.now - timestampMs(start);
  if (start === undefined || !(ago >= 0 && ago <= DAY_START_MAX_MS)) bad('day_start_time is not a recent midnight');
  const dayStart = timestampMs(start);
  const sendersStart =
    request.sendersStartTime === undefined ? dayStart - DAYS_BEFORE_MS : timestampMs(request.sendersStartTime);
  if (sendersStart > dayStart || ctx.now - sendersStart > SENDERS_MAX_MS) bad('senders_start_time is out of range');
  return mailSummary(ctx.store, ctx.now, { dayStart, sendersStart }, await neighbourCounts(ctx.env, start));
}

/**
 * The last 7 UTC days' decisions (today included) per label, in one grouped read of their rows: confident labels, the
 * owner's corrections in Gmail and in the review queue (of a decision's label, or of an uncertain one's most likely),
 * uncertain decisions and the ones shown.
 */
export function labelReport(ctx: ApiContext): ReturnType<typeof create<typeof LabelReportSchema>> {
  const start = Math.floor(ctx.now / DAY) * DAY - 6 * DAY;
  type Row = {
    label: string | null;
    outcome: string;
    shown: number;
    gmail: number;
    review: number;
    fallback: number;
    n: number;
  };
  const rows = ctx.store.all<Row>(
    `SELECT coalesce(selected.target_id, d.label_id, d.top_label) AS label, d.outcome, d.shown,
       sum(d.verdict_source = 'gmail' AND d.verdict IN ('confirmed', 'corrected') AND coalesce(verdict.target_id, d.verdict_label, '') != coalesce(selected.target_id, d.label_id, d.top_label, '')) AS gmail,
       sum(d.verdict_source = 'review' AND coalesce(verdict.target_id, d.verdict_label, '') != coalesce(selected.target_id, d.label_id, d.top_label, '')) AS review,
       sum(d.label_id = 'p1' AND d.unsure_reason IN ('low_confidence', 'views_disagree', 'no_match') AND d.outcome IN ('applied', 'suggested')) AS fallback,
       count(*) AS n
     FROM decisions d LEFT JOIN label_aliases selected ON selected.source_id = coalesce(d.label_id, d.top_label)
       LEFT JOIN label_aliases verdict ON verdict.source_id = d.verdict_label
     WHERE d.decided_at >= ? AND d.outcome != 'skipped' GROUP BY label, d.outcome, d.shown`,
    start,
  );
  const per = new Map<
    string,
    { auto: number; gmail: number; review: number; unsure: number; shown: number; fallback: number }
  >();
  const total = { decided: 0, auto: 0, none: 0, unsure: 0, shown: 0, fallback: 0 };
  for (const row of rows) {
    const auto = row.outcome === 'applied' || row.outcome === 'suggested';
    total.decided += row.n;
    if (auto) total.auto += row.n;
    total.fallback += row.fallback;
    if (row.outcome === 'none') total.none += row.n;
    if (row.outcome === 'unsure') total.unsure += row.n;
    if (row.outcome === 'unsure' && row.shown === 1) total.shown += row.n;
    if (row.label === null) continue;
    const entry = per.get(row.label) ?? { auto: 0, gmail: 0, review: 0, unsure: 0, shown: 0, fallback: 0 };
    entry.fallback += row.fallback;
    if (auto) entry.auto += row.n;
    if (row.outcome === 'unsure') entry.unsure += row.n;
    if (row.outcome === 'unsure' && row.shown === 1) entry.shown += row.n;
    entry.gmail += row.gmail;
    entry.review += row.review;
    per.set(row.label, entry);
  }
  return create(LabelReportSchema, {
    name: 'labelReport',
    labels: ctx.store.labels().map((label) => {
      const entry = per.get(label.id);
      return create(LabelCountSchema, {
        label: labelName(label.id),
        autoCount: entry?.auto ?? 0,
        gmailCorrectionCount: entry?.gmail ?? 0,
        reviewCorrectionCount: entry?.review ?? 0,
        unsureCount: entry?.unsure ?? 0,
        shownCount: entry?.shown ?? 0,
        fallbackCount: entry?.fallback ?? 0,
      });
    }),
    decidedCount: total.decided,
    autoCount: total.auto,
    noLabelCount: total.none,
    unsureCount: total.unsure,
    shownCount: total.shown,
    fallbackCount: total.fallback,
  });
}

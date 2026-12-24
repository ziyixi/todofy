/**
 * TodofyCore (`inbox-v1`): the single writer of the ledger and its serial executor.
 *
 * Runs in the `todofy-core` Worker and is reached only through the gateway's COORDINATOR binding
 * over JS RPC (todofy/gateway/worker/src/coordinator.ts).
 */
import { DurableObject } from 'cloudflare:workers';
import type { VarsOf } from '@ziyixi/ai-kit';
import { InvalidInput, parseRunId, parseRunOpInput, type OpRun } from '@ziyixi/ops-kit';
import type { JsonObject } from '@ziyixi/proto/protobuf';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { readCapped } from '@ziyixi/proto/read-capped';
import { step } from '@ziyixi/tracing';
import { limitedD1 } from '@ziyixi/worker-kit/d1';
import { mailSummary } from '../../ai/mail-summary.ts';
import { ApiError } from '../core/api-errors.ts';
import {
  BACKOFF_BASE,
  DAY,
  HOUR,
  MINUTE,
  postponeDelay,
  REPORT_ON_DEMAND_BUDGET,
  summaryGivesUp,
  WATCHDOG,
} from '../core/backoff.ts';
import { ContractError, MAX_EVENT_BYTES, parseMailEvent, UUID, type MailEvent } from '../core/contract.ts';
import { Step, type StepPoint } from '../core/metrics.ts';
import { storedBrief } from '../core/mailbox.ts';
import * as modelInput from '../core/model-input.ts';
import { stableJson } from '../core/notes-archive.ts';
import * as catalogRules from '../core/op-catalog.ts';
import * as opsRules from '../core/ops.ts';
import type { EventDetailDict } from '../core/owner-ui.ts';
import { cleanSummary, contentNotice } from '../core/render.ts';
import * as views from '../core/sql/views.ts';
import { allowedActions, Code, EventState, Reconcile } from '../core/vocab.ts';
import { flag, integer, sourceId, type Env } from '../env.ts';
import * as api from './api.ts';
import { ledgerBackup, type LedgerBackup } from './backup.ts';
import { SummaryEnding, type Ending } from './ending.ts';
import { failed, NO_CONTENT, notFound, type CoreResult, type Result } from './http.ts';
import * as ledger from './ledger.ts';
import { handleMail, type MailAnswer } from './mail.ts';
import * as metrics from './metrics.ts';
import { fallbackModels, getModelSettings } from './model-settings.ts';
import * as model from './model.ts';
import * as notesArchive from './notes-archive.ts';
import * as opCatalog from './op-catalog.ts';
import * as ops from './ops.ts';
import { handleOwnerUi, type UiAnswer } from './owner-ui.ts';
import * as reports from './reports.ts';
import { tickRetention } from './retention.ts';
import { asStr, errorName, nowMs, nowS, optStr, sha256Hex, sha256Text, utf8Prefix } from './util.ts';

export const DEFAULT_TOKEN_BUDGET = 3_000_000;
export const DEFAULT_BACKOFF_BASE_MS = BACKOFF_BASE * 1000;
export const DEFAULT_WATCHDOG_MS = WATCHDOG * 1000;
export const SUMMARY_SHARE_PERCENT = 80;
export const MAX_SUMMARY_BYTES = 64 << 10;
export const REPORT_HOURLY_LIMIT = 30;
export const RECOMPUTE_CLAIM_STALE_S = 3 * REPORT_ON_DEMAND_BUDGET;
export const TIMELINE_LIMIT = 100;
export const TICK_RETRY = 10 * MINUTE;
export const CANARY_MAX_ATTEMPTS = 3;
export const RETENTION_CONTINUE = MINUTE;
export const USAGE_KEEP_DAYS = 7;
/** D1 ends a query itself after 30 s. One that is silent for longer would hold the only alarm, and every mail with it. */
const D1_WAIT_MS = 30_000;
/** The mail whose start D1 did not confirm, in the object's own storage until recoverInterrupted has seen it. */
const UNCONFIRMED = 'unconfirmed_summary';

const CANARY_TRANSIENT: ReadonlySet<string> = new Set([Code.SUMMARY_FAILED, Code.LLM_QUOTA]);
const NEWSLETTER_KINDS = new Set([reports.SUMMARY, reports.RECOMMENDATION]);
const TICK_COLUMNS = ['next_report', 'next_maintenance'] as const;
type SummaryResult = model.ModelResult<string>;
type TickColumn = (typeof TICK_COLUMNS)[number];
const SET_CONTROL: Readonly<Record<TickColumn, string>> = {
  next_report: 'UPDATE control SET next_report = ? WHERE id = 1',
  next_maintenance: 'UPDATE control SET next_maintenance = ? WHERE id = 1',
};

const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK (id = 1), next_reminder_check INTEGER NOT NULL DEFAULT 0, next_report INTEGER NOT NULL DEFAULT 0, next_maintenance INTEGER NOT NULL DEFAULT 0, todoist_blocked_until INTEGER NOT NULL DEFAULT 0)',
  'INSERT INTO control (id) VALUES (1) ON CONFLICT DO NOTHING',
  'CREATE TABLE IF NOT EXISTS llm_usage (day TEXT PRIMARY KEY, reserved_tokens INTEGER NOT NULL DEFAULT 0, used_tokens INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0)',
  'DROP TABLE IF EXISTS todoist_calls',
  'DROP TABLE IF EXISTS plus_cache',
  'DROP TABLE IF EXISTS mail_brief_job',
  'DROP TABLE IF EXISTS mail_brief_queue',
  'DROP TABLE IF EXISTS plus_receipts',
  'DROP TABLE IF EXISTS native_task_requests',
  'DROP TABLE IF EXISTS gtd_state',
  'DROP TABLE IF EXISTS ops_report',
  'CREATE TABLE IF NOT EXISTS report_requests (hour_bucket INTEGER PRIMARY KEY, count INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS report_failures (kind TEXT NOT NULL, top_n INTEGER NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (kind, top_n, day))',
  'CREATE TABLE IF NOT EXISTS llm_inflight (event_id TEXT PRIMARY KEY, day TEXT NOT NULL, reserved INTEGER NOT NULL)',
] as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

type OpsAnswer<T> = { readonly ok: T } | { readonly error: string };

function utcDay(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function logFields(fields: Record<string, unknown>): void {
  console.log(JSON.stringify(fields));
}

/** What an ops call answers for an error: the input's own code, else `unavailable` with the failure logged. */
function opsRefusal(error: unknown, failure: string): { readonly error: 'invalid_input' | 'unavailable' } {
  if (error instanceof InvalidInput) return { error: 'invalid_input' };
  logFields({ ops: failure, error: errorName(error) });
  return { error: 'unavailable' };
}

async function requestHash(fields: Record<string, unknown>): Promise<string> {
  return await sha256Text(stableJson(fields));
}

function afterSeconds(seconds: number): number {
  return Math.ceil(nowMs() / 1000 + seconds);
}

export class TodofyCore extends DurableObject<Env> {
  readonly sql: SqlStorage;
  readonly backup: LedgerBackup;
  readonly ending: SummaryEnding;
  running = false;
  woken = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, DB: limitedD1(env.DB, D1_WAIT_MS) });
    this.sql = ctx.storage.sql;
    for (const statement of [
      ...DO_SCHEMA,
      ...metrics.DO_SCHEMA,
      ...ops.DO_SCHEMA,
      ...opCatalog.DO_SCHEMA,
      ...notesArchive.DO_SCHEMA,
    ]) {
      this.sql.exec(statement);
    }
    this.ending = new SummaryEnding(ctx.storage, this.backoffBase());
    this.backup = ledgerBackup(ctx.storage, this.env, (last) => ops.backupDeferUntil(this.sql, nowMs(), last));
  }

  // ---- RPC methods (the gateway's COORDINATOR binding) ----

  override fetch(): Response {
    return notFound();
  }

  private async answerResult(work: Promise<Result>): Promise<CoreResult> {
    try {
      return (await work).wire();
    } catch {
      return failed(503, ApiError.UNAVAILABLE).wire();
    }
  }

  async mail(method: string, request: string): Promise<MailAnswer> {
    return await handleMail({ env: this.env, backup: this.backup }, method, request);
  }

  async ingest(idempotencyKey: string | null, body: ReadableStream<Uint8Array> | null): Promise<CoreResult> {
    if (flag(this.env, 'MAINTENANCE_MODE')) {
      return failed(503, ApiError.MAINTENANCE).wire();
    }
    if (!(await this.backup.serves())) {
      await body?.cancel().catch(() => undefined);
      return failed(503, ApiError.UNAVAILABLE, 30).wire();
    }
    return await this.answerResult(this.ingestBody(idempotencyKey ?? '', body));
  }

  async newsletter(kind: string, query: string): Promise<CoreResult> {
    if (!NEWSLETTER_KINDS.has(kind)) return failed(404, ApiError.NOT_FOUND).wire();
    if (!(await this.backup.serves())) return failed(503, ApiError.UNAVAILABLE, 30).wire();
    return await this.answerResult(reports.serveReport(this.env, this, kind, query));
  }

  async newsletter_auth_failure(): Promise<CoreResult> {
    if (!(await this.backup.serves())) return failed(503, ApiError.UNAVAILABLE, 30).wire();
    return await this.answerResult(reports.countAuthFailure(this.env.DB, nowS()));
  }

  async owner_ui(owner: string, method: string, request: string, cursor: string | null = null): Promise<UiAnswer> {
    return await handleOwnerUi({
      env: this.env,
      coordinator: this,
      owner,
      method,
      requestJson: request,
      cursorJson: cursor,
    });
  }

  setup(): api.CoreSetup {
    return api.setupData(this.env);
  }

  // ---- ops-v1 & ops.catalog.v1 ----

  async ops_status(): Promise<OpsAnswer<opsWire.OpsStatus>> {
    const now = nowS();
    try {
      return { ok: await ops.readOpsStatus(this.env, this, now) };
    } catch (error) {
      logFields({ ops: 'status_unavailable', error: errorName(error) });
      return { ok: ops.unavailableOpsStatus(this.env, this.sql, now) };
    }
  }

  async ops_set_guard(inputJson: string): Promise<OpsAnswer<opsWire.GuardState>> {
    let state: opsWire.GuardState;
    try {
      const wanted = opsRules.guardInput(opsRules.loads(inputJson), nowMs());
      const [nextState, released] = ops.setGuard(this.sql, wanted, nowMs());
      state = nextState;
      if (released) {
        const now = nowS();
        this.sql.exec('UPDATE control SET next_maintenance = min(next_maintenance, ?) WHERE id = 1', now);
        metrics.setNextFlush(this.sql, Math.min(metrics.nextFlush(this.sql), now));
        await this.wake();
      }
    } catch (error) {
      return opsRefusal(error, 'set_guard_failed');
    }
    logFields({ ops: 'guard', level: state.level, reason: state.reason });
    return { ok: state };
  }

  async ops_canary_result(eventId: string): Promise<OpsAnswer<opsWire.CanaryResult>> {
    try {
      const checked = opsRules.parseEventId(eventId);
      if (!(await this.backup.serves())) return { error: 'unavailable' };
      return { ok: await ops.opsCanary(this.env, this, checked, nowS()) };
    } catch (error) {
      return opsRefusal(error, 'canary_result_failed');
    }
  }

  async ops_run_op(inputJson: string): Promise<OpsAnswer<OpRun>> {
    let run: OpRun;
    try {
      const request = parseRunOpInput(opsRules.loads(inputJson));
      if (request.op === catalogRules.RETRY_STUCK_EVENTS && !(await this.backup.serves()))
        return { error: 'unavailable' };
      run = await opCatalog.runOp(this.asOpCatalogCore(), request, nowMs());
      const paused = run.op === catalogRules.PAUSE_PROCESSING && run.state === catalogRules.SUCCEEDED;
      if (run.state === catalogRules.QUEUED || paused) await this.wake();
    } catch (error) {
      return opsRefusal(error, 'run_op_failed');
    }
    logFields({ ops: 'run_op', op: run.op, state: run.state, code: run.code ?? null });
    return { ok: run };
  }

  ops_get_op_run(runId: string): OpsAnswer<OpRun> {
    let run: OpRun | null;
    try {
      run = opCatalog.readOpRun(this.asOpCatalogCore(), parseRunId(runId), nowMs());
    } catch (error) {
      return opsRefusal(error, 'get_op_run_failed');
    }
    return run === null ? { error: 'not_found' } : { ok: run };
  }

  private asOpCatalogCore(): opCatalog.OpCatalogCore {
    return {
      env: this.env,
      sql: this.sql,
      running: this.running,
      runFitsBudget: (now) => this.runFitsBudget(now),
      summarizeEvent: (row, now, attempt) => this.summarizeEvent(row, now, attempt),
    };
  }

  runFitsBudget(now: number): boolean {
    const usage = this.usage(now);
    return usage.reserved_tokens + usage.used_tokens + model.OUTPUT_TOKEN_ALLOWANCE <= this.runTokenLimit();
  }

  usageFacts(now: number): {
    readonly used_tokens: number;
    readonly reserved_tokens: number;
    readonly token_budget: number;
    readonly calls: number;
  } {
    return { ...this.usage(now), token_budget: this.tokenBudget() };
  }

  private async ingestBody(key: string, stream: ReadableStream<Uint8Array> | null): Promise<Result> {
    const body = await readCapped(stream, MAX_EVENT_BYTES);
    if (body === null) return failed(413, ApiError.PAYLOAD_TOO_LARGE);
    let event: MailEvent;
    try {
      event = parseMailEvent(body);
    } catch (error) {
      const reason = error instanceof ContractError ? error.reason : 'shape';
      logFields({ ingest: 'rejected', reason });
      return failed(400, ApiError.INVALID_PAYLOAD);
    }
    if (key !== event.eventId) {
      logFields({ ingest: 'rejected', reason: 'idempotency_key' });
      return failed(400, ApiError.INVALID_PAYLOAD);
    }
    const digest = await sha256Hex(body);
    const stored = await ledger.ingest(this.env.DB, {
      sourceId: sourceId(this.env),
      eventId: event.eventId,
      payload: decoder.decode(body),
      payloadHash: digest,
      now: nowS(),
      canaryRunId: event.canaryRunId,
    });
    logFields({ ingest: stored, event_id: event.eventId, canary: event.canaryRunId !== null });
    if (stored === ledger.Stored.CONFLICT) return failed(409, ApiError.EVENT_CONFLICT);
    // Also for a mail that is here already: the first delivery may have been stored without an answer from D1.
    await this.wake();
    return NO_CONTENT;
  }

  async wake(): Promise<void> {
    if (this.running) {
      this.woken = true;
      return;
    }
    const current = await this.ctx.storage.getAlarm();
    const now = nowMs();
    if (current === null || current > now) {
      await this.ctx.storage.setAlarm(now);
    }
  }

  async applyReconcile(input: {
    readonly owner: string;
    readonly eventId: string;
    readonly action: string;
    readonly version: number;
    readonly actionRequestId: string;
    readonly taskId: string | null;
  }): Promise<ApiError | null> {
    const db = this.env.DB;
    const now = nowS();
    const hash = await requestHash({
      event_id: input.eventId,
      action: input.action,
      version: input.version,
      task_id: input.taskId,
    });
    const claim = await ledger.findAction(db, input.owner, input.actionRequestId, hash);
    if (claim.claim === ledger.Claim.CONFLICT) return ApiError.ACTION_REQUEST_CONFLICT;
    if (claim.claim === ledger.Claim.REPLAY) return null;
    const row = await ledger.getEvent(db, sourceId(this.env), input.eventId);
    if (row === null) return ApiError.NOT_FOUND;
    if (row.version !== input.version) return ApiError.VERSION_CONFLICT;
    if (!allowedActions(row.state, row.lastErrorCode, row.canary).includes(input.action as Reconcile)) {
      return ApiError.ACTION_NOT_ALLOWED;
    }
    const action: ledger.OwnerAction = {
      owner: input.owner,
      actionRequestId: input.actionRequestId,
      kind: input.action,
      requestHash: hash,
    };
    const isRetry = input.action === Reconcile.RETRY_SUMMARY;
    const to = isRetry ? EventState.PENDING : EventState.IGNORED;
    const moved = await ledger.transition(db, row, to, {
      actor: ledger.OWNER,
      now,
      code: isRetry ? '' : Code.DISMISSED_BY_OWNER,
      action,
      columns: isRetry ? { attemptCount: 0, crashes: 0, nextAttemptAt: now } : { nextAttemptAt: 0 },
    });
    if (moved === null) return ApiError.VERSION_CONFLICT;
    logFields({ reconcile: input.action, event_id: input.eventId, state: to });
    await this.wake();
    return null;
  }

  async recomputeOutcome(
    owner: string,
    actionRequestId: string,
    kind: string,
    topN: number,
  ): Promise<readonly [number, JsonObject | ApiError]> {
    const db = this.env.DB;
    const now = nowS();
    const hash = await requestHash({ kind, top_n: topN });
    const claim = await ledger.claimAction(db, { owner, actionRequestId, kind: 'recompute', requestHash: hash, now });
    if (claim.claim === ledger.Claim.CONFLICT) return [409, ApiError.ACTION_REQUEST_CONFLICT];
    if (claim.claim === ledger.Claim.REPLAY) {
      if (claim.httpStatus === 200) return [200, JSON.parse(claim.resultRef ?? 'null') as JsonObject];
      const took = await ledger.takeOverAction(db, {
        owner,
        actionRequestId,
        requestHash: hash,
        now,
        staleBefore: now - RECOMPUTE_CLAIM_STALE_S,
      });
      if (!took) return [503, ApiError.UNAVAILABLE];
    }
    const [status, result] = await this.computeReport(kind, topN, now);
    if (status === 200) {
      await ledger.finishAction(db, owner, actionRequestId, JSON.stringify(result), status);
    } else {
      await ledger.releaseAction(db, owner, actionRequestId);
    }
    return [status, result];
  }

  async computeReport(kind: string, topN: number, now: number): Promise<readonly [number, JsonObject | ApiError]> {
    try {
      return [
        200,
        await reports.computeReport({
          env: this.env,
          coordinator: this,
          kind,
          topN,
          now,
          budgetMs: REPORT_ON_DEMAND_BUDGET * 1000,
        }),
      ];
    } catch (error) {
      if (error instanceof reports.ReportError) return [error.status, error.code];
      logFields({ report: 'failed', kind, top_n: topN, error: errorName(error) });
      return [503, ApiError.UNAVAILABLE];
    }
  }

  private buildEventDetail(
    row: ledger.EventRow,
    now: number,
    cached: Record<string, unknown> | null,
    timelineRows: readonly Record<string, unknown>[],
    hasLegacyText: boolean,
  ): EventDetailDict {
    const event = this.storedEvent(row);
    const base = api.eventSummary(
      {
        event_id: row.eventId,
        state: row.state,
        last_error_code: row.lastErrorCode,
        attempt_count: row.attemptCount,
        task_id: row.taskId || asStr(cached?.['task_id']),
        created_at: row.createdAt,
        updated_at: row.updatedAt,
        next_attempt_at: row.nextAttemptAt,
        imported: row.imported,
      },
      now,
    );
    const cachedSubject = cached !== null ? asStr(cached['subject']) : null;
    const cachedSummary = cached !== null ? asStr(cached['summary']) : '';
    const cachedModel = cached !== null ? asStr(cached['model']) : '';
    return {
      ...base,
      version: row.version,
      crashes: row.crashes,
      subject: event !== null ? event.subject : cachedSubject,
      brief: storedBrief(asStr(cached?.['brief']), cachedSummary) || null,
      from: event !== null && event.fromAddresses[0] !== undefined ? event.fromAddresses[0].address : null,
      summary: row.summary || cachedSummary || null,
      summary_model: row.summaryModel || cachedModel || null,
      todo_body: row.todoBody || null,
      todoist_request_id: row.todoistRequestId || null,
      allowed_actions: [...allowedActions(row.state, row.lastErrorCode, row.canary)],
      transitions: timelineRows.map((step) => ({
        at: api.timestamp(Math.trunc(Number(step['at']))),
        from_state: optStr(step['from_state']),
        to_state: asStr(step['to_state']),
        error_code: asStr(step['error_code']) || null,
        actor: asStr(step['actor']),
      })),
      has_legacy_text: hasLegacyText,
      ...(row.canary ? { canary: true } : {}),
    };
  }

  async eventDetail(eventId: string): Promise<EventDetailDict | null> {
    if (!UUID.test(eventId)) return null;
    const db = this.env.DB;
    const row = await ledger.getEvent(db, sourceId(this.env), eventId);
    if (row === null) return null;
    const now = nowS();
    const [timeline, summary, legacy] = await db.batch<Record<string, unknown>>([
      db.prepare(views.TIMELINE.sql).bind(eventId, TIMELINE_LIMIT),
      db.prepare(views.SUMMARY_OF_EVENT.sql).bind(eventId),
      db.prepare(views.LEGACY_TEXT_READABLE.sql).bind(eventId, now),
    ]);
    return this.buildEventDetail(
      row,
      now,
      summary?.results[0] ?? null,
      timeline?.results ?? [],
      (legacy?.results.length ?? 0) > 0,
    );
  }

  async budgets(): Promise<{
    readonly next_alarm_at: string | null;
    readonly gemini: {
      readonly day: string;
      readonly token_budget: number;
      readonly reserved_tokens: number;
      readonly used_tokens: number;
      readonly calls: number;
      readonly models: readonly string[];
      readonly email_models: readonly string[];
      readonly summary_token_limit: number;
    };
  }> {
    const now = nowS();
    const usage = this.usage(now);
    const alarm = await this.ctx.storage.getAlarm();
    const selected = await getModelSettings(this.env);
    return {
      next_alarm_at: alarm === null ? null : api.timestamp(Math.floor(alarm / 1000)),
      gemini: {
        day: utcDay(now),
        token_budget: this.tokenBudget(),
        reserved_tokens: usage.reserved_tokens,
        used_tokens: usage.used_tokens,
        calls: usage.calls,
        models: [selected.reportModel],
        email_models: [selected.emailModel],
        summary_token_limit: this.summaryTokenLimit(),
      },
    };
  }

  opPaused(): boolean {
    return ops.readPause(this.sql, nowMs()) !== null;
  }

  // ---- budgets ----

  reserveTokens(tokens: number, now: number, limit: number | null = null): boolean {
    const day = utcDay(now);
    this.sql.exec('INSERT INTO llm_usage (day) VALUES (?) ON CONFLICT DO NOTHING', day);
    this.sql.exec('DELETE FROM llm_usage WHERE day < ?', utcDay(now - USAGE_KEEP_DAYS * DAY));
    const ceiling = limit === null ? this.tokenBudget() : limit;
    const cursor = this.sql.exec(
      'UPDATE llm_usage SET reserved_tokens = reserved_tokens + ? WHERE day = ? AND reserved_tokens + used_tokens + ? <= ?',
      tokens,
      day,
      tokens,
      ceiling,
    );
    return cursor.rowsWritten > 0;
  }

  settleTokens(reserved: number, used: number, now: number): void {
    const day = utcDay(now);
    this.sql.exec('INSERT INTO llm_usage (day) VALUES (?) ON CONFLICT DO NOTHING', day);
    this.sql.exec(
      'UPDATE llm_usage SET reserved_tokens = max(reserved_tokens - ?, 0), used_tokens = used_tokens + ?, calls = calls + 1 WHERE day = ?',
      reserved,
      used,
      day,
    );
  }

  takeReportSlot(now: number): boolean {
    const hour = Math.floor(now / HOUR);
    this.sql.exec('DELETE FROM report_requests WHERE hour_bucket < ?', hour);
    this.sql.exec('INSERT INTO report_requests (hour_bucket, count) VALUES (?, 0) ON CONFLICT DO NOTHING', hour);
    const cursor = this.sql.exec(
      'UPDATE report_requests SET count = count + 1 WHERE hour_bucket = ? AND count < ?',
      hour,
      REPORT_HOURLY_LIMIT,
    );
    return cursor.rowsWritten > 0;
  }

  reportFailures(kind: string, topN: number, day: string): number {
    const rows = this.sql
      .exec('SELECT count FROM report_failures WHERE kind = ? AND top_n = ? AND day = ?', kind, topN, day)
      .toArray();
    return rows[0] === undefined ? 0 : Math.trunc(Number(rows[0]['count']));
  }

  countReportFailure(kind: string, topN: number, day: string): void {
    this.sql.exec('DELETE FROM report_failures WHERE day < ?', day);
    this.sql.exec(
      'INSERT INTO report_failures (kind, top_n, day, count) VALUES (?, ?, ?, 1) ON CONFLICT (kind, top_n, day) DO UPDATE SET count = count + 1',
      kind,
      topN,
      day,
    );
  }

  recordStep(point: StepPoint, now: number): void {
    metrics.recordMetric(this.env, this.sql, point, now);
  }

  private settleInterruptedSummaries(): void {
    for (const row of this.sql.exec('SELECT event_id, day, reserved FROM llm_inflight').toArray()) {
      const reserved = Math.trunc(Number(row['reserved']));
      this.sql.exec(
        'UPDATE llm_usage SET reserved_tokens = max(reserved_tokens - ?, 0), used_tokens = used_tokens + ?, calls = calls + 1 WHERE day = ?',
        reserved,
        reserved,
        asStr(row['day']),
      );
      this.sql.exec('DELETE FROM llm_inflight WHERE event_id = ?', asStr(row['event_id']));
    }
  }

  private usage(now: number): {
    readonly reserved_tokens: number;
    readonly used_tokens: number;
    readonly calls: number;
  } {
    const rows = this.sql
      .exec('SELECT reserved_tokens, used_tokens, calls FROM llm_usage WHERE day = ?', utcDay(now))
      .toArray();
    const row = rows[0];
    if (row === undefined) return { reserved_tokens: 0, used_tokens: 0, calls: 0 };
    return {
      reserved_tokens: Math.trunc(Number(row['reserved_tokens'])),
      used_tokens: Math.trunc(Number(row['used_tokens'])),
      calls: Math.trunc(Number(row['calls'])),
    };
  }

  private tokenBudget(): number {
    return integer(this.env, 'GEMINI_DAILY_TOKEN_BUDGET', DEFAULT_TOKEN_BUDGET);
  }

  private runTokenLimit(): number {
    return catalogRules.runTokenLimit(this.tokenBudget());
  }

  private summaryTokenLimit(): number {
    return Math.floor((this.tokenBudget() * SUMMARY_SHARE_PERCENT) / 100);
  }

  private control(): Record<TickColumn, number> {
    const row = this.sql.exec('SELECT next_report, next_maintenance FROM control WHERE id = 1').one();
    return {
      next_report: Math.trunc(Number(row['next_report'])),
      next_maintenance: Math.trunc(Number(row['next_maintenance'])),
    };
  }

  private msVar(name: string, fallback: number): number {
    return integer(this.env, name, fallback);
  }

  // ---- alarm loop ----

  private consumeWoken(): boolean {
    const was = this.woken;
    this.woken = false;
    return was;
  }

  override async alarm(): Promise<void> {
    if (this.running) {
      this.woken = true;
      return;
    }
    this.running = true;
    this.woken = false;
    try {
      await this.runLoop();
    } finally {
      this.running = false;
      if (this.consumeWoken()) await this.wake();
    }
  }

  private async runLoop(): Promise<void> {
    const { storage } = this.ctx;
    const { env } = this;
    if (flag(env, 'MAINTENANCE_MODE')) {
      opCatalog.holdOpRun(this.asOpCatalogCore(), nowMs());
      await storage.setAlarm(nowMs() + DAY * 1000);
      return;
    }
    const now = nowS();
    await this.armWatchdog();
    // Even recovery, metrics and retention mutate the ledger. Nothing runs on a partial copy.
    if (!(await this.backup.serves())) {
      if (this.backup.due() <= nowMs()) await this.backup.step();
      await storage.setAlarm(this.backup.due());
      return;
    }
    this.settleInterruptedSummaries();
    const unconfirmed = storage.kv.get<string>(UNCONFIRMED) ?? null;
    await ledger.recoverInterrupted(env.DB, now, {
      held: opCatalog.currentOpEvent(this.asOpCatalogCore()),
      unconfirmed,
      ended: this.ending.kept?.row.eventId ?? null,
    });
    if (unconfirmed !== null) storage.kv.delete(UNCONFIRMED);
    if (this.backup.jobDue() <= nowMs()) await this.backup.step();
    if (this.backup.holdsLedger()) {
      await storage.setAlarm(this.backup.jobDue());
      return;
    }
    if (this.ending.kept !== null) await this.ending.store(env.DB, now);
    let worked = false;
    if (opsRules.holdsProcessing(ops.switches(env, this.sql, nowMs()))) {
      opCatalog.holdOpRun(this.asOpCatalogCore(), nowMs());
    } else if (this.ending.kept === null) {
      worked = (await this.stepSummary(now)) || (await opCatalog.stepOpRun(this.asOpCatalogCore(), nowMs()));
    }
    if (!worked) await this.runIdleBackgroundTasks();
    await this.runTicks();
    await storage.setAlarm(await this.nextAlarmMs(worked));
  }

  private async runIdleBackgroundTasks(): Promise<void> {
    if (this.backup.due() <= nowMs()) {
      await this.armWatchdog();
      try {
        await this.backup.step();
      } catch (error) {
        logFields({ second_copy: 'error', error: errorName(error) });
      }
    }
    if (notesArchive.archiveDueS(this.env, this.sql) <= nowS()) {
      await this.armWatchdog();
      try {
        await notesArchive.runNotesArchive(this.env, this.sql, nowS());
      } catch (error) {
        logFields({ notes_archive: 'error', error: errorName(error) });
        notesArchive.deferArchive(this.sql, nowS());
      }
    }
  }

  private async armWatchdog(): Promise<void> {
    await this.ctx.storage.setAlarm(nowMs() + this.msVar('WATCHDOG_MS', DEFAULT_WATCHDOG_MS));
  }

  private async stepSummary(now: number): Promise<boolean> {
    const row = await ledger.nextDue(this.env.DB, now);
    if (row === null) return false;
    await this.summarizeEvent(row, now, null);
    return true;
  }

  private storedEvent(row: ledger.EventRow): MailEvent | null {
    if (row.payload === null) return null;
    try {
      return parseMailEvent(encoder.encode(row.payload));
    } catch {
      return null;
    }
  }

  private backoffBase(): number {
    return this.msVar('BACKOFF_BASE_MS', DEFAULT_BACKOFF_BASE_MS) / 1000;
  }

  private retryAt(attempts: number, retryAfter = 0): number {
    return afterSeconds(postponeDelay(attempts, retryAfter, this.backoffBase()));
  }

  async summarizeEvent(row: ledger.EventRow, now: number, attempt: opCatalog.Attempt | null): Promise<void> {
    await step('mail.summarize', [row.eventId], () => this.summarize(row, now, attempt));
  }

  private async summarize(row: ledger.EventRow, now: number, attempt: opCatalog.Attempt | null): Promise<void> {
    const db = this.env.DB;
    const event = this.storedEvent(row);
    const canary = row.canary || event?.canaryRunId != null;
    const stuck = canary ? EventState.IGNORED : EventState.FAILED_SUMMARY;
    if (event === null || event.unreadable) {
      const code = event !== null ? Code.MAIL_NEEDS_REVIEW : Code.INVALID_SAVED_EVENT;
      await ledger.transition(db, row, stuck, { actor: ledger.WORKER, now, code, columns: { nextAttemptAt: 0 } });
      attempt?.end('failed');
      return;
    }
    // Read before the summary is begun: without an answer the mail is left as it is.
    const selected = (await getModelSettings(this.env)).emailModel;
    const vars = { notice: contentNotice(event), content: modelInput.fenced(modelInput.summaryContent(event)) };
    const reserved = model.reservation(mailSummary, vars);
    const limit = attempt === null ? this.summaryTokenLimit() : this.runTokenLimit();
    if (!this.reserveTokens(reserved, now, limit)) {
      if (attempt !== null) {
        attempt.noBudget();
        return;
      }
      const tomorrow = now - (now % DAY) + DAY;
      await ledger.transition(db, row, canary ? EventState.IGNORED : EventState.PENDING, {
        actor: ledger.WORKER,
        now,
        code: Code.LLM_BUDGET_EXHAUSTED,
        columns: { nextAttemptAt: canary ? 0 : tomorrow },
      });
      return;
    }
    await this.executeSummary({ row, event, canary, vars, selected, reserved, now, attempt });
  }

  /** Begins a summary in the ledger, before the model is asked: null when the mail has moved on. */
  private async begin(row: ledger.EventRow, now: number): Promise<ledger.EventRow | null> {
    try {
      return await ledger.transition(this.env.DB, row, EventState.SUMMARIZING, { actor: ledger.WORKER, now });
    } catch (error) {
      // An error too may come after the write, and a silent D1 may do it later. The version tells when the mail is
      // taken up again.
      this.ctx.storage.kv.put(UNCONFIRMED, row.eventId);
      logFields({ summary: 'unconfirmed', event_id: row.eventId });
      throw error;
    }
  }

  private async executeSummary(input: {
    readonly row: ledger.EventRow;
    readonly event: MailEvent;
    readonly canary: boolean;
    readonly vars: VarsOf<typeof mailSummary>;
    readonly selected: string;
    readonly reserved: number;
    readonly now: number;
    readonly attempt: opCatalog.Attempt | null;
  }): Promise<void> {
    const { row, event, canary, vars, selected, reserved, now, attempt } = input;
    let used = 0;
    attempt?.begin(row.eventId, row.version);
    this.sql.exec(
      'INSERT OR REPLACE INTO llm_inflight (event_id, day, reserved) VALUES (?, ?, ?)',
      row.eventId,
      utcDay(now),
      reserved,
    );
    let running: ledger.EventRow | null;
    let started: number;
    let result: SummaryResult;
    try {
      running = await this.begin(row, now);
      if (running === null) {
        attempt?.end('skipped');
        return;
      }
      used = reserved;
      started = nowMs();
      result = await model.generate(this.env, mailSummary, {
        vars,
        model: selected,
        fallbackModels: fallbackModels(selected),
      });
      used = result.usageAvailable ? result.tokens : reserved;
    } finally {
      this.sql.exec('DELETE FROM llm_inflight WHERE event_id = ?', row.eventId);
      this.settleTokens(reserved, used, now);
    }
    attempt?.charge(result.costMicrousd);
    this.recordStep(metrics.geminiPoint(canary ? Step.CANARY : Step.SUMMARY, result, nowMs() - started), now);
    this.ending.keep(this.endingOf({ running, event, canary, result, once: attempt !== null }));
    const written = await this.ending.store(this.env.DB, nowS());
    // Without an answer of D1 the operation settles this mail when it goes on (settleLost).
    if (written === 'waits') return;
    attempt?.end(written === 'dropped' ? 'skipped' : result.output !== null ? 'completed' : 'failed');
  }

  /** What the ledger is to say of the mail now; `once` for an operation, which does not ask again by itself. */
  private endingOf(input: {
    readonly running: ledger.EventRow;
    readonly event: MailEvent;
    readonly canary: boolean;
    readonly result: SummaryResult;
    readonly once: boolean;
  }): Ending {
    const { running: row, event, canary, result, once } = input;
    const actor = ledger.WORKER;
    if (result.output !== null) {
      if (canary) logFields({ canary: 'ok', event_id: row.eventId });
      const columns = { summaryModel: result.model, attemptCount: 0, nextAttemptAt: 0 };
      const completed = canary
        ? null
        : {
            subject: event.subject,
            summary: cleanSummary(utf8Prefix(result.output, MAX_SUMMARY_BYTES), event),
            model: result.model,
          };
      return { row, to: EventState.COMPLETE, options: { actor, completed, columns } };
    }
    const code = result.code ?? Code.SUMMARY_FAILED;
    const attempts = row.attemptCount;
    const again = canary
      ? CANARY_TRANSIENT.has(code) && attempts + 1 < CANARY_MAX_ATTEMPTS
      : !once && !summaryGivesUp(attempts, code, nowS() - row.createdAt);
    const to = again ? EventState.PENDING : canary ? EventState.IGNORED : EventState.FAILED_SUMMARY;
    if (canary) logFields({ canary: to, event_id: row.eventId, code });
    const nextAttemptAt = again ? this.retryAt(attempts, result.retryAfter) : 0;
    return { row, to, options: { actor, code, columns: { attemptCount: attempts + 1, nextAttemptAt } } };
  }

  private async runTicks(): Promise<void> {
    const ctrl = this.control();
    for (const column of TICK_COLUMNS) {
      const now = nowS();
      if (ctrl[column] > now) continue;
      if (column === 'next_maintenance') {
        const held = ops.deferJobUntil(this.sql, opsRules.Job.RETENTION, now);
        if (held !== null) {
          this.sql.exec(SET_CONTROL[column], held);
          continue;
        }
      }
      await this.armWatchdog();
      let finished = false;
      let nextAt: number;
      try {
        nextAt = await this.runTick(column, now);
        finished = true;
      } catch (error) {
        logFields({ tick: column, error: errorName(error) });
        nextAt = now + TICK_RETRY;
      }
      this.sql.exec(SET_CONTROL[column], nextAt);
      if (column === 'next_maintenance' && opsRules.completedRun(finished, nextAt, now, RETENTION_CONTINUE)) {
        ops.recordJobRun(this.sql, opsRules.Job.RETENTION, now);
      }
    }
    await this.runMetricsTick();
  }

  private async runMetricsTick(): Promise<void> {
    const now = nowS();
    if (metrics.nextFlush(this.sql) > now) return;
    const held = ops.deferJobUntil(this.sql, opsRules.Job.METRICS_ROLLUP, now);
    if (held !== null) {
      metrics.setNextFlush(this.sql, held);
      return;
    }
    await this.armWatchdog();
    let finished = false;
    let nextAt: number;
    try {
      nextAt = await metrics.flushMetrics(this.env, this.sql, now);
      finished = true;
    } catch (error) {
      logFields({ tick: 'metrics', error: errorName(error) });
      nextAt = now + TICK_RETRY;
    }
    metrics.setNextFlush(this.sql, nextAt);
    if (opsRules.completedRun(finished, nextAt, now, metrics.CONTINUE)) {
      ops.recordJobRun(this.sql, opsRules.Job.METRICS_ROLLUP, now);
    }
  }

  private async runTick(column: TickColumn, now: number): Promise<number> {
    if (column === 'next_report') return await reports.tickReports(this.env, this, now);
    const more = await tickRetention(this.env.DB, this.env, now);
    return now + (more ? RETENTION_CONTINUE : DAY);
  }

  private async nextAlarmMs(worked: boolean): Promise<number> {
    const soon = nowMs() + 1000;
    if (worked || this.woken) return soon;
    const ctrl = this.control();
    const times: number[] = [ctrl.next_report, ctrl.next_maintenance, metrics.nextFlush(this.sql)];
    const backupAt = this.backup.due();
    if (Number.isFinite(backupAt)) times.push(Math.ceil(backupAt / 1000));
    const held = ops.readPause(this.sql, nowMs());
    if (held !== null) times.push(Math.ceil(held[0] / 1000));
    const waits = flag(this.env, 'PROCESSING_PAUSED') || held !== null;
    const { kept } = this.ending;
    if (kept !== null) times.push(kept.nextAt);
    else if (!waits) {
      const due = await ledger.nextWakeAt(this.env.DB);
      if (due !== null) times.push(due);
    }
    const archiveAt = notesArchive.archiveDueS(this.env, this.sql);
    if (Number.isFinite(archiveAt)) times.push(Math.ceil(archiveAt));
    return Math.max(Math.min(...times) * 1000, soon);
  }
}

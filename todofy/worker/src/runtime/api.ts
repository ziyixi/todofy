/**
 * The ledger's readers behind the owner API, inside the coordinator.
 */
import { offsetModifier, zoneFormat, zoneSegments } from '@ziyixi/proto/time-zone';
import { DAY, HOUR } from '../core/backoff.ts';
import { storedBrief } from '../core/mailbox.ts';
import type {
  EventDayDict,
  EventFilter,
  EventHourDict,
  EventSummaryDict,
  LegacyTextDict,
  OverviewDict,
  SecondsRange,
} from '../core/owner-ui.ts';
import { rfc3339 } from '../core/render.ts';
import { ACTIVE_STATES } from '../core/sql/index.ts';
import * as views from '../core/sql/views.ts';
import { ALWAYS_ATTENTION_STATES, ATTENTION_AGE_SECONDS, EventState, TERMINAL_STATES } from '../core/vocab.ts';
import { flag, sourceId, variable, type Env } from '../env.ts';
import type { LedgerBackup } from './backup.ts';
import { asStr, nowMs } from './util.ts';

export const MAX_INTEGER = 2 ** 52;
export const NEWEST_FIRST_START: readonly [number, string] = [MAX_INTEGER, ''];
export const OLDEST_FIRST_START: readonly [number, string] = [-1, ''];

export function timestamp(seconds: number): string {
  return rfc3339(new Date(seconds * 1000));
}

export function eventSummary(row: Record<string, unknown>, now: number): EventSummaryDict {
  const state = asStr(row['state']);
  const createdAt = Math.trunc(Number(row['created_at']));
  const updatedAt = Math.trunc(Number(row['updated_at']));
  const nextAttemptRaw = Math.trunc(Number(row['next_attempt_at']));
  const nextAttempt = state === EventState.PENDING ? timestamp(Math.max(nextAttemptRaw, createdAt)) : null;
  const lastError = asStr(row['last_error_code']);
  const taskId = asStr(row['task_id']);
  return {
    event_id: asStr(row['event_id']),
    state,
    error_code: lastError || null,
    attempt_count: Math.trunc(Number(row['attempt_count'])),
    task_id: taskId || null,
    received_at: timestamp(createdAt),
    updated_at: timestamp(updatedAt),
    next_attempt_at: nextAttempt,
    attention:
      ALWAYS_ATTENTION_STATES.has(state) || (!TERMINAL_STATES.has(state) && createdAt <= now - ATTENTION_AGE_SECONDS),
    imported: Boolean(row['imported']),
    subject: asStr(row['subject']) || null,
    brief: storedBrief(asStr(row['brief']), asStr(row['head'])) || null,
  };
}

export interface ApiCoordinatorView {
  readonly backup: LedgerBackup;
  budgets(): Promise<{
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
  }>;
  opPaused(): boolean;
}

export async function overviewData(env: Env, coordinator: ApiCoordinatorView): Promise<OverviewDict> {
  const now = Math.floor(nowMs() / 1000);
  const db = env.DB;
  const source = sourceId(env);
  const [counts, attention, received, due, held] = await db.batch<Record<string, unknown>>([
    db.prepare(views.ACTIVE_COUNTS.sql).bind(source),
    db.prepare(views.ATTENTION_COUNT.sql).bind(source, now - ATTENTION_AGE_SECONDS),
    db.prepare(views.RECEIVED_SINCE.sql).bind(source, now - DAY),
    db.prepare(views.OLDEST_DUE.sql).bind(now),
    db.prepare(views.BUDGET_HELD.sql).bind(now),
  ]);
  const budgets = await coordinator.budgets();
  const perState: Record<string, number> = {};
  for (const row of counts?.results ?? []) {
    perState[String(row['state'])] = Math.trunc(Number(row['n']));
  }
  const activeCounts: Record<string, number> = {};
  for (const state of ACTIVE_STATES) activeCounts[state] = perState[state] ?? 0;
  const oldestDueRaw = due?.results[0]?.['at'];
  return {
    build: variable(env, 'BUILD_SHA', 'unknown'),
    now: timestamp(now),
    flags: {
      maintenance_mode: flag(env, 'MAINTENANCE_MODE'),
      processing_paused: flag(env, 'PROCESSING_PAUSED') || coordinator.opPaused(),
    },
    counts: activeCounts,
    attention_count: Math.trunc(Number(attention?.results[0]?.['n'] ?? 0)),
    received_24h: Math.trunc(Number(received?.results[0]?.['n'] ?? 0)),
    next_alarm_at: budgets.next_alarm_at,
    oldest_due_at:
      oldestDueRaw === null || oldestDueRaw === undefined ? null : timestamp(Math.trunc(Number(oldestDueRaw))),
    gemini: { ...budgets.gemini, held_summaries: Math.trunc(Number(held?.results[0]?.['n'] ?? 0)) },
    backup: coordinator.backup.overview(),
  };
}

export interface EventPageInput extends EventFilter {
  readonly after: readonly [number, string] | null;
  readonly limit: number;
}

export async function eventPage(
  env: Env,
  input: EventPageInput,
): Promise<readonly [EventSummaryDict[], readonly [number, string] | null]> {
  const now = Math.floor(nowMs() / 1000);
  const db = env.DB;
  const source = sourceId(env);
  let statement: D1PreparedStatement;
  if (input.attention) {
    // A page starts after its cursor, the first one at the range's own start: (until, '') sorts before every event
    // received in the second `until`.
    const [createdAt, eventId] = input.after ?? [input.from ?? OLDEST_FIRST_START[0], ''];
    statement = db
      .prepare(views.ATTENTION_PAGE.sql)
      .bind(source, now - ATTENTION_AGE_SECONDS, createdAt, eventId, input.until ?? MAX_INTEGER, input.limit + 1);
  } else {
    const [createdAt, eventId] = input.after ?? [input.until ?? NEWEST_FIRST_START[0], ''];
    const range = [createdAt, eventId, input.from ?? OLDEST_FIRST_START[0], input.limit + 1];
    statement =
      input.state === null
        ? db.prepare(views.RECENT_PAGE.sql).bind(source, ...range)
        : db.prepare(views.RECENT_PAGE_BY_STATE.sql).bind(source, input.state, ...range);
  }
  const rows = (await statement.all()).results;
  let following: readonly [number, string] | null = null;
  if (rows.length > input.limit) {
    const last = rows[input.limit - 1];
    if (last !== undefined) {
      following = [Math.trunc(Number(last['created_at'])), asStr(last['event_id'])];
    }
  }
  return [rows.slice(0, input.limit).map((row) => eventSummary(row, now)), following];
}

/** The days a summary goes back at most. */
const SUMMARY_DAYS = 1000;

/**
 * The events each local day received, from the oldest one kept to today, and where those days start (null while there is
 * no event). One statement per stretch of one UTC offset, in one batch: a day with a clock change is in two of them.
 */
export async function eventDays(
  env: Env,
  timeZone: string,
): Promise<{ readonly start: string | null; readonly days: readonly EventDayDict[] }> {
  const format = zoneFormat(timeZone);
  const db = env.DB;
  const source = sourceId(env);
  const oldest = await db.prepare(views.OLDEST_EVENT.sql).bind(source).first<{ at: number }>();
  if (oldest === null) return { start: null, days: [] };
  const now = Math.floor(nowMs() / 1000);
  const start = Math.min(Math.max(oldest.at, now - SUMMARY_DAYS * DAY), now);
  // A sample a day: the range is years, and no zone changes its offset twice within a day.
  const zone = zoneSegments(format, start * 1000, now * 1000, DAY * 1000);
  const bounds = [start, ...zone.starts.slice(1).map((ms) => ms / 1000), MAX_INTEGER];
  const answers = await db.batch<{ day: string; state: string; n: number; attention: number }>(
    zone.offsets.map((offset, index) =>
      db
        .prepare(views.EVENT_DAYS.sql)
        .bind(
          offsetModifier(offset),
          now - ATTENTION_AGE_SECONDS,
          source,
          bounds[index] ?? 0,
          bounds[index + 1] ?? MAX_INTEGER,
        ),
    ),
  );
  const days = new Map<string, { day: string; counts: Record<string, number>; attention: number }>();
  for (const { day, state, n, attention } of answers.flatMap((answer) => answer.results)) {
    const entry = days.get(day) ?? { day, counts: {}, attention: 0 };
    entry.counts[state] = (entry.counts[state] ?? 0) + n;
    entry.attention += attention;
    days.set(day, entry);
  }
  return { start: timestamp(start), days: [...days.values()] };
}

/** The events each hour of `range` received, counted from its start, oldest first. */
export async function eventHours(env: Env, { from, until }: SecondsRange): Promise<readonly EventHourDict[]> {
  const { results } = await env.DB.prepare(views.EVENT_HOURS.sql)
    .bind(from, sourceId(env), from, until)
    .all<{ hour: number; state: string; n: number }>();
  const hours = new Map<number, { start: string; counts: Record<string, number> }>();
  for (const { hour, state, n } of results) {
    const entry = hours.get(hour) ?? { start: timestamp(from + hour * HOUR), counts: {} };
    entry.counts[state] = n;
    hours.set(hour, entry);
  }
  return [...hours.values()];
}

export async function legacyTextData(env: Env, key: string): Promise<LegacyTextDict | null> {
  const row = await env.DB.prepare(views.LEGACY_TEXT.sql).bind(key).first();
  if (row === null) return null;
  const expiresAt =
    row['expires_at'] === null || row['expires_at'] === undefined ? null : Math.trunc(Number(row['expires_at']));
  if (expiresAt !== null && expiresAt <= Math.floor(nowMs() / 1000)) return null;
  return {
    event_id: asStr(row['event_id']),
    created_at: timestamp(Math.trunc(Number(row['created_at']))),
    expires_at: expiresAt === null ? null : timestamp(expiresAt),
    text: asStr(row['text']),
  };
}

export interface CoreSetup {
  readonly mail_source_id: string;
  readonly configured: Readonly<Record<string, boolean>>;
}

export function setupData(env: Env): CoreSetup {
  return {
    mail_source_id: sourceId(env),
    configured: { model_router: env.MODEL_ROUTER !== undefined },
  };
}

/**
 * Operating metrics inside the coordinator (core/metrics.ts has the shapes and the rules).
 */
import { DAY, MINUTE } from '../core/backoff.ts';
import * as core from '../core/metrics.ts';
import * as sql from '../core/sql/metrics.ts';
import { EventState } from '../core/vocab.ts';
import { sourceId, type Env } from '../env.ts';
import type { ModelResult } from './model.ts';
import { asStr, errorName, optStr } from './util.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS metric_counts (day TEXT NOT NULL, key TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (day, key))',
  'CREATE TABLE IF NOT EXISTS metric_latency (day TEXT NOT NULL, seconds INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS metric_latency_day ON metric_latency (day, seconds)',
  'CREATE TABLE IF NOT EXISTS metric_flush (id INTEGER PRIMARY KEY CHECK (id = 1), next_at INTEGER NOT NULL DEFAULT 0, cursor INTEGER, cursor_event TEXT, cursor_at INTEGER, flushed_day TEXT)',
  'INSERT INTO metric_flush (id) VALUES (1) ON CONFLICT DO NOTHING',
] as const;

const ADD_COUNT =
  'INSERT INTO metric_counts (day, key, value) VALUES (?, ?, ?) ON CONFLICT (day, key) DO UPDATE SET value = value + excluded.value';

export const WALK_PAGE = 500;
export const WALK_PAGES = 3;
export const DAYS_PER_FLUSH = 7;
export const FLUSH_OFFSET = 5 * MINUTE;
export const CONTINUE = MINUTE;
export const KEEP_DAYS = 400;
export const EXPIRE_BATCH = 100;
export const DEFAULT_API_DAYS = 30;
export const MAX_API_DAYS = 90;
export const MAX_KEYS_PER_DAY = 16;

export function geminiPoint(step: core.Step, result: ModelResult, upstreamMs: number): core.StepPoint {
  const { verdict } = result;
  return {
    step,
    outcome: verdict.ok ? 'ok' : 'failed',
    code: verdict.code ?? '',
    model: result.model,
    upstreamMs,
    tokensIn: result.promptTokens,
    tokensOut: Math.max(result.tokens - result.promptTokens, 0),
    attempts: result.attempts,
  };
}

export function writePoint(env: Env, point: core.StepPoint): void {
  const dataset = env.METRICS;
  if (dataset === undefined) return;
  try {
    dataset.writeDataPoint(core.stepDataPoint(point));
  } catch (error) {
    console.log(JSON.stringify({ metrics: 'write_failed', error: errorName(error) }));
  }
}

export function recordMetric(env: Env, store: SqlStorage, point: core.StepPoint, now: number): void {
  writePoint(env, point);
  try {
    const day = core.dayOf(now);
    for (const [key, value] of Object.entries(core.stepCounters(point))) {
      store.exec(ADD_COUNT, day, key, value);
    }
  } catch (error) {
    console.log(JSON.stringify({ metrics: 'count_failed', error: errorName(error) }));
  }
}

export function nextFlush(store: SqlStorage): number {
  const row = store.exec('SELECT next_at FROM metric_flush WHERE id = 1').one();
  return Math.trunc(Number(row['next_at']));
}

export function setNextFlush(store: SqlStorage, at: number): void {
  store.exec('UPDATE metric_flush SET next_at = ? WHERE id = 1', at);
}

interface FlushRow {
  readonly cursor: number | null;
  readonly cursor_event: string | null;
  readonly cursor_at: number | null;
  readonly flushed_day: string | null;
}

async function cursorHolds(db: D1Database, state: FlushRow): Promise<boolean> {
  if (state.cursor === null) return false;
  const cursor = Math.trunc(state.cursor);
  if (cursor === 0) return true;
  const row = await db.prepare(sql.CURSOR_ROW.sql).bind(cursor).first<{ event_id: string; at: number }>();
  const holds =
    row !== null &&
    state.cursor_at !== null &&
    row.event_id === state.cursor_event &&
    Math.trunc(row.at) === Math.trunc(state.cursor_at);
  if (!holds) console.log(JSON.stringify({ metrics: 'cursor_reset', cursor }));
  return holds;
}

interface TransitionWalkRow {
  readonly id: number;
  readonly event_id: string;
  readonly at: number;
  readonly from_state: string | null;
  readonly to_state: string;
  readonly received_at: number | null;
  readonly canary_run_id: string | null;
}

async function walkTransitions(input: {
  readonly env: Env;
  readonly store: SqlStorage;
  readonly startCursor: number;
  readonly firstOpen: string;
  readonly midnight: number;
}): Promise<boolean> {
  const { env, store, firstOpen, midnight } = input;
  const source = sourceId(env);
  let cursor = input.startCursor;
  for (let page = 0; page < WALK_PAGES; page += 1) {
    const rows = (
      await env.DB.prepare(sql.TRANSITIONS_AFTER.sql).bind(source, cursor, WALK_PAGE).all<TransitionWalkRow>()
    ).results;
    let reachedToday = false;
    const counts = new Map<string, number>();
    const latencies: [string, number][] = [];
    let last: readonly [string, number] | null = null;
    for (const row of rows) {
      const at = Math.trunc(row.at);
      if (at >= midnight) {
        reachedToday = true;
        break;
      }
      cursor = Math.trunc(row.id);
      last = [row.event_id, at];
      const day = core.dayOf(at);
      if (day < firstOpen || row.canary_run_id !== null) continue;
      for (const key of core.transitionKeys(row.from_state, row.to_state)) {
        const pairKey = `${day}\0${key}`;
        counts.set(pairKey, (counts.get(pairKey) ?? 0) + 1);
      }
      if (row.to_state === EventState.COMPLETE && row.received_at !== null) {
        latencies.push([day, Math.max(at - Math.trunc(row.received_at), 0)]);
      }
    }
    for (const [pairKey, value] of counts.entries()) {
      const [day = '', key = ''] = pairKey.split('\0');
      store.exec(ADD_COUNT, day, key, value);
    }
    for (const [day, seconds] of latencies) {
      store.exec('INSERT INTO metric_latency (day, seconds) VALUES (?, ?)', day, seconds);
    }
    if (last !== null) {
      store.exec(
        'UPDATE metric_flush SET cursor = ?, cursor_event = ?, cursor_at = ? WHERE id = 1',
        cursor,
        last[0],
        last[1],
      );
    }
    if (reachedToday || rows.length < WALK_PAGE) return true;
  }
  return false;
}

function readDayValues(store: SqlStorage, day: string): Record<string, number> {
  const counted = store.exec('SELECT key, value FROM metric_counts WHERE day = ?', day).toArray();
  const latencies = store.exec('SELECT seconds FROM metric_latency WHERE day = ? ORDER BY seconds', day).toArray();
  const counts: Record<string, number> = {};
  for (const row of counted) counts[asStr(row['key'])] = Math.trunc(Number(row['value']));
  return core.dayValues(
    counts,
    latencies.map((row) => Math.trunc(Number(row['seconds']))),
  );
}

function forgetBefore(store: SqlStorage, day: string): void {
  store.exec('DELETE FROM metric_counts WHERE day < ?', day);
  store.exec('DELETE FROM metric_latency WHERE day < ?', day);
}

export async function flushMetrics(env: Env, store: SqlStorage, now: number): Promise<number> {
  const today = core.dayOf(now);
  const tomorrow = core.dayStart(today) + DAY + FLUSH_OFFSET;
  const rawState = store
    .exec('SELECT cursor, cursor_event, cursor_at, flushed_day FROM metric_flush WHERE id = 1')
    .one();
  const state: FlushRow = {
    cursor: rawState['cursor'] === null ? null : Math.trunc(Number(rawState['cursor'])),
    cursor_event: optStr(rawState['cursor_event']),
    cursor_at: rawState['cursor_at'] === null ? null : Math.trunc(Number(rawState['cursor_at'])),
    flushed_day: optStr(rawState['flushed_day']),
  };
  if (state.cursor === null || state.flushed_day === null || !(await cursorHolds(env.DB, state))) {
    const newestRow = await env.DB.prepare(sql.LAST_TRANSITION.sql).first<{ id: number }>();
    const newest = Math.trunc(newestRow?.id ?? 0);
    const row =
      newest > 0
        ? await env.DB.prepare(sql.CURSOR_ROW.sql).bind(newest).first<{ event_id: string; at: number }>()
        : null;
    store.exec(
      'UPDATE metric_flush SET cursor = ?, cursor_event = ?, cursor_at = ?, flushed_day = ? WHERE id = 1',
      newest,
      row === null ? null : row.event_id,
      row === null ? null : Math.trunc(row.at),
      today,
    );
    forgetBefore(store, core.shiftDay(today, 1));
    return tomorrow;
  }
  const firstOpen = core.shiftDay(state.flushed_day, 1);
  if (!(await walkTransitions({ env, store, startCursor: state.cursor, firstOpen, midnight: core.dayStart(today) }))) {
    return now + CONTINUE;
  }
  forgetBefore(store, firstOpen);
  const yesterday = core.shiftDay(today, -1);
  const days = core.daysFrom(firstOpen, yesterday).slice(0, DAYS_PER_FLUSH);
  if (days.length === 0) return tomorrow;
  const statements = days.map((day) =>
    env.DB.prepare(sql.WRITE_DAY.sql).bind(day, JSON.stringify(readDayValues(store, day))),
  );
  statements.push(env.DB.prepare(sql.EXPIRE_DAYS.sql).bind(core.dayOf(now - KEEP_DAYS * DAY), EXPIRE_BATCH));
  await env.DB.batch(statements);
  const lastDay = days[days.length - 1] ?? yesterday;
  store.exec('UPDATE metric_flush SET flushed_day = ? WHERE id = 1', lastDay);
  forgetBefore(store, core.shiftDay(lastDay, 1));
  return lastDay < yesterday ? now + CONTINUE : tomorrow;
}

export async function dayPage(
  db: D1Database,
  size: number,
  before: string | null,
  now: number,
): Promise<readonly [core.DailyMetricsDay[], string | null]> {
  const yesterday = core.shiftDay(core.dayOf(now), -1);
  const oldest = core.dayOf(now - KEEP_DAYS * DAY);
  const last =
    before === null ? yesterday : core.shiftDay(before, -1) < yesterday ? core.shiftDay(before, -1) : yesterday;
  if (last < oldest) return [[], null];
  const shifted = core.shiftDay(last, -(size - 1));
  const first = shifted > oldest ? shifted : oldest;
  const count = core.daysFrom(first, last).length;
  const rows = (
    await db
      .prepare(sql.DAYS.sql)
      .bind(first, last, count * MAX_KEYS_PER_DAY)
      .all<{ day: string; key: string; value: number }>()
  ).results;
  const series = core.dailySeries(
    rows.map((row) => [row.day, row.key, row.value] as const),
    first,
    count,
  );
  return [series.reverse(), first > oldest ? first : null];
}

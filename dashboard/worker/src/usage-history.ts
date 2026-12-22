/**
 * Home's usage history (docs/design.md §20): two HomeState tables and the judgements made on them. Nothing here calls
 * a provider: the days come from the usage reads Home already makes (usage.ts), one GraphQL query per tick.
 *
 * - `usage_days`: one row per quota line and UTC day, what the account used that day and its largest consumers by app,
 *   kept HISTORY_DAYS. A day is written once, when the first successful read of a later day replaces the day's last
 *   read (`rollover`). Ticks are half-hourly: a day whose last read came more than DAY_END_SLACK_MS before its end
 *   (failed reads, a restore) is unknown (null), so a known day misses at most that last stretch. A line Cloudflare
 *   reports per day (requests, rows, Durable Object duration, neurons) is that read's value; a line it reports only as a
 *   period's total (Workers CPU of the Paid billing period, R2 operations of the UTC month) is the growth since the
 *   day before's row, or the total on the period's first day, and unknown (null) without the day before or when that
 *   day's last read was early too.
 * - `usage_windows`: windows of expected usage, registered by the owner on Home (a line or every line, from–to and the
 *   extra expected) or by Home's operation `usage_window` (the agent's or the assistant's: to the run's end, the line
 *   of the run's item or every line, no amount; from now, or from the day a line's anomaly item is about,
 *   windowStartOf). At most WINDOWS_OPEN_MAX open or still to come; an ended one is kept
 *   WINDOW_KEEP_DAYS. A window changes only what Home reports: it starts, stops and cancels nothing.
 *
 * The judgements, each on a line: a day's baseline is the median of the same weekday in the BASELINE_WEEKS weeks before
 * (all of them, or none); a complete day above ANOMALY_FACTOR times a baseline above zero is high, and an anomaly when
 * no window of the line (or of every line) overlaps it. The exhaustion forecast of a monthly row of the active plan
 * takes the use per day over the last RATE_DAYS complete days (at least RATE_MIN_DAYS of them), each without what the
 * windows expected that day, and compares what is left of the allowance, less what the windows still expect, with
 * what that rate uses until the period ends; the days left count each window's extra as it falls due.
 */
import {
  ANOMALY_FACTOR,
  BASELINE_WEEKS,
  DAY_END_SLACK_MS,
  FIRST_LINE,
  HISTORY_DAYS,
  HISTORY_LINES,
  RATE_DAYS,
  RATE_MIN_DAYS,
  WINDOW_AHEAD_DAYS,
  WINDOW_KEEP_DAYS,
  WINDOW_MAX_DAYS,
  WINDOW_PAST_DAYS,
  WINDOWS_OPEN_MAX,
} from './api-types.ts';
import type {
  QuotaPlan,
  QuotaRow,
  UsageAnomaly,
  UsageConsumer,
  UsageDay,
  UsageForecast,
  UsageWindow,
} from './api-types.ts';
import type { UsageDoc } from './docs.ts';
import { QUOTA_BREAKDOWN_MAX } from './idl.ts';
import type { ReadRows } from './items/audit.ts';
import { entryOfScript, resourceByMatch } from './registry.ts';
import type { RegistryDef } from './registry-types.ts';
import { DAY_MS, iso, round1, utcDay } from './time.ts';
import { BREAKDOWN_RESOURCE_KIND, UNKNOWN_DIMENSION } from './usage.ts';

export { FIRST_LINE, HISTORY_LINES };
export type QuotaLine = (typeof HISTORY_LINES)[number];
/** A window of every line. */
export const ALL_LINES = 'all';
export type WindowQuota = QuotaLine | typeof ALL_LINES;
export type WindowVia = UsageWindow['via'];

export function isQuotaLine(value: string): value is QuotaLine {
  return (HISTORY_LINES as readonly string[]).includes(value);
}

/** A day's largest consumers kept (UsageDay.top). */
export const TOP_MAX = 3;
/** Rows of usage_windows at most: the open and future ones, then the most recently ended (the oldest ended make room). */
export const WINDOWS_KEPT = 16;
/** A stored day's JSON at most (consumers, a period's total): far above what it holds. */
export const DAY_DOC_MAX = 2048;

/** HomeState's usage tables (the backup copies both). */
export const USAGE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS usage_days (
    quota TEXT NOT NULL,
    day TEXT NOT NULL,
    used REAL,
    read_at INTEGER NOT NULL,
    doc TEXT NOT NULL CHECK (length(doc) <= ${String(DAY_DOC_MAX)}),
    PRIMARY KEY (quota, day)
  )`,
  'CREATE INDEX IF NOT EXISTS usage_days_by_day ON usage_days (day)',
  `CREATE TABLE IF NOT EXISTS usage_windows (
    id TEXT PRIMARY KEY,
    quota TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
    extra REAL CHECK (extra IS NULL OR extra >= 0),
    via TEXT NOT NULL CHECK (via IN ('owner_home', 'agent', 'owner_mcp')),
    run_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS usage_windows_by_end ON usage_windows (ends_at)',
];

/** A consumer as stored: an app's (registry entry) or a measured key's; values in the line's unit. */
export type Consumer =
  { readonly app: string; readonly value: number } | { readonly name: string; readonly value: number };

/** One stored day of a line. */
export interface DayRecord {
  readonly quota: QuotaLine;
  readonly day: string;
  readonly used: number | null;
  readonly read_at: number;
  /** A line read as a period's total: that total at read_at, and the period's first day; else null. */
  readonly cum: number | null;
  readonly period: string | null;
  readonly top: readonly Consumer[];
  /** A total line's consumers of the period so far (its next day's growth is taken from them); else null. */
  readonly cum_top: readonly Consumer[] | null;
  /**
   * True once a window of the line (or of every line) overlapped the day: written when the day is, or when a later
   * window covers it, so the day stays explained after the window is pruned.
   */
  readonly explained?: true;
}

export interface WindowRecord {
  readonly id: string;
  readonly quota: WindowQuota;
  readonly starts_at: number;
  readonly ends_at: number;
  /** The use expected on top of the usual over the whole window; null: not stated. */
  readonly extra: number | null;
  readonly via: WindowVia;
  /** The operation run that registered it (Home's `usage_window`); null for the owner's on Home. */
  readonly run_id: string | null;
  readonly created_at: number;
}

/** A forecast as Home computes it: the wire's, and the period's length (the brief's headline counts the next one). */
export interface Forecast extends UsageForecast {
  readonly quota: QuotaLine;
  readonly period_days: number;
}

/** `usage_forecast` in HomeState's `state`: what the tick (or a change of a window or the plan) last computed. */
export interface ForecastDoc {
  readonly at: number;
  /** The UTC day it was computed on: its anomalies are of the day before. */
  readonly day: string;
  readonly plan: QuotaPlan;
  readonly forecasts: readonly Forecast[];
  readonly anomalies: readonly UsageAnomaly[];
}

/** `day` moved by `days` (negative: back). */
export function dayOffset(day: string, days: number): string {
  return utcDay(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
}

function dayStart(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** Whether a read of `day` at `at` came late enough to stand for the whole day (DAY_END_SLACK_MS). */
function readLate(day: string, at: number): boolean {
  return at >= dayStart(day) + DAY_MS - DAY_END_SLACK_MS;
}

// ---- a day of a line ------------------------------------------------------------------------------------------

/** How a read measures a line: the day's own value, or a period's total (its first day); null when it does not. */
interface Measured {
  readonly total: boolean;
  readonly row: QuotaRow;
  readonly period: string | null;
}

function measured(doc: UsageDoc, line: QuotaLine): Measured | null {
  const free = doc.rows.find((row) => row.id === line);
  if (free?.period === 'daily') return { total: false, row: free, period: null };
  if (free?.period === 'monthly') return doc.month === null ? null : { total: true, row: free, period: doc.month };
  const paid = doc.paid_rows?.find((row) => row.id === line);
  if (paid?.period === 'monthly' && doc.billing_period_start != null)
    return { total: true, row: paid, period: doc.billing_period_start };
  return null;
}

function keyOf(consumer: Consumer): string {
  return 'app' in consumer ? `app:${consumer.app}` : `key:${consumer.name}`;
}

function ranked(consumers: Iterable<Consumer>, max: number): Consumer[] {
  return [...consumers].sort((a, b) => b.value - a.value || keyOf(a).localeCompare(keyOf(b))).slice(0, max);
}

/**
 * A row's breakdown by app: a storage key through its registered resource, a script through its registered Worker;
 * a Workers AI model, an unregistered key and `unknown` stay their measured key.
 */
export function consumersOf(row: QuotaRow, registry: RegistryDef, max: number = QUOTA_BREAKDOWN_MAX): Consumer[] {
  const kind = BREAKDOWN_RESOURCE_KIND[row.id];
  const sums = new Map<string, Consumer>();
  for (const item of row.breakdown) {
    const app =
      item.name === UNKNOWN_DIMENSION || row.id === 'ai_neurons'
        ? undefined
        : kind !== undefined
          ? resourceByMatch(kind, item.name, registry)?.entry
          : entryOfScript(item.name, registry);
    const consumer: Consumer = app === undefined ? { name: item.name, value: item.value } : { app, value: item.value };
    const key = keyOf(consumer);
    const before = sums.get(key);
    sums.set(key, before === undefined ? consumer : { ...before, value: before.value + consumer.value });
  }
  return ranked(
    [...sums.values()].map((consumer) => ({ ...consumer, value: round1(consumer.value) })),
    max,
  );
}

/** The growth of each consumer in both lists (the breakdown keeps the five largest: one new to it has no value before). */
function growth(now: readonly Consumer[], before: readonly Consumer[]): Consumer[] {
  const prior = new Map(before.map((consumer) => [keyOf(consumer), consumer.value]));
  const grown: Consumer[] = [];
  for (const consumer of now) {
    const value = prior.get(keyOf(consumer));
    if (value !== undefined && consumer.value > value)
      grown.push({ ...consumer, value: round1(consumer.value - value) });
  }
  return ranked(grown, TOP_MAX);
}

/**
 * The day rows of `doc`'s read (its UTC day), each line it measures: the day's own value with its largest consumers, or
 * a period's total's growth since `before` (that line's row of the day before, same period, read late that day), or the
 * total itself on the period's first day. `over`: the day is over, so a read early in it leaves its value unknown (the
 * period's total is kept); today so far is not over.
 */
export function dayRecords(
  doc: UsageDoc,
  before: ReadonlyMap<QuotaLine, DayRecord>,
  registry: RegistryDef,
  over = true,
): DayRecord[] {
  if (doc.fetched_at === null || doc.day === null) return [];
  const whole = !over || readLate(doc.day, doc.fetched_at);
  const out: DayRecord[] = [];
  for (const line of HISTORY_LINES) {
    const read = measured(doc, line);
    if (read === null) continue;
    const base = { quota: line, day: doc.day, read_at: doc.fetched_at };
    if (!read.total) {
      const used = whole ? read.row.used : null;
      out.push({
        ...base,
        used,
        cum: null,
        period: null,
        top: used === null ? [] : consumersOf(read.row, registry, TOP_MAX),
        cum_top: null,
      });
      continue;
    }
    const all = consumersOf(read.row, registry);
    const { used, top } = whole ? totalUse(read, before.get(line), doc.day, all) : UNKNOWN_USE;
    out.push({ ...base, used, cum: read.row.used, period: read.period, top, cum_top: all });
  }
  return out;
}

const UNKNOWN_USE = { used: null, top: [] } as const;

/**
 * A period total's value on `day` and its consumers `all`: the total itself on the period's first day, or its growth
 * since `prior` (the line's row of the day before, same period, read late that day); unknown otherwise.
 */
function totalUse(
  read: Measured,
  prior: DayRecord | undefined,
  day: string,
  all: Consumer[],
): Pick<DayRecord, 'used' | 'top'> {
  const total = read.row.used;
  if (total === null) return UNKNOWN_USE;
  if (day === read.period) return { used: total, top: all.slice(0, TOP_MAX) };
  if (
    prior?.period === read.period &&
    prior.cum !== null &&
    prior.day === dayOffset(day, -1) &&
    readLate(prior.day, prior.read_at)
  )
    return { used: round1(Math.max(0, total - prior.cum)), top: growth(all, prior.cum_top ?? []) };
  return UNKNOWN_USE;
}

// ---- judgements -----------------------------------------------------------------------------------------------

/** The median of the same weekday's BASELINE_WEEKS values before a day, oldest last; null unless all are known. */
export function baselineOf(values: readonly (number | null)[]): number | null {
  if (values.length < BASELINE_WEEKS || values.some((value) => value === null)) return null;
  const sorted = (values.slice(0, BASELINE_WEEKS) as number[]).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return round1(
    sorted.length % 2 === 1
      ? (sorted[middle] as number)
      : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2,
  );
}

/** The days of a day's baseline: the same weekday 1 to BASELINE_WEEKS weeks before. */
export function baselineDays(day: string): string[] {
  return Array.from({ length: BASELINE_WEEKS }, (_, week) => dayOffset(day, -7 * (week + 1)));
}

/** Above ANOMALY_FACTOR times a baseline above zero (a zero baseline gives no ratio). */
export function isHigh(used: number | null, baseline: number | null): boolean {
  return used !== null && baseline !== null && baseline > 0 && used > ANOMALY_FACTOR * baseline;
}

function covers(window: WindowRecord, line: QuotaLine): boolean {
  return window.quota === ALL_LINES || window.quota === line;
}

/** Whether a window of `line` (or of every line) overlaps the instants [from, to). */
export function explained(
  windows: readonly WindowRecord[],
  line: QuotaLine,
  from: number,
  to: number = from + DAY_MS,
): boolean {
  return windows.some((window) => covers(window, line) && window.starts_at < to && window.ends_at > from);
}

/** What the windows of `line` expect within [from, to): each one's extra spread evenly over it. */
export function expectedIn(windows: readonly WindowRecord[], line: QuotaLine, from: number, to: number): number {
  let sum = 0;
  for (const window of windows) {
    if (window.quota !== line || window.extra === null) continue;
    const overlap = Math.min(to, window.ends_at) - Math.max(from, window.starts_at);
    if (overlap > 0) sum += (window.extra * overlap) / (window.ends_at - window.starts_at);
  }
  return sum;
}

/** What is left of an allowance, and the rate (a day) it is used at. */
export interface Burn {
  readonly remaining: number;
  readonly rate: number;
}

/**
 * Days from `now` until `rate` (a day) and the windows' expected extra of `line`, each spread over its window, use
 * `remaining`: walked over the windows' starts and ends before `end`, so an extra counts only as it falls due; Infinity
 * when they do not before `end`.
 */
export function daysUntilOut(
  windows: readonly WindowRecord[],
  line: QuotaLine,
  { remaining, rate }: Burn,
  now: number,
  end: number,
): number {
  if (remaining <= 0) return 0;
  const cuts = windows
    .filter((window) => window.quota === line && window.extra !== null)
    .flatMap((window) => [window.starts_at, window.ends_at])
    .filter((at) => at > now && at < end)
    .sort((a, b) => a - b);
  let from = now;
  let left = remaining;
  for (const to of [...cuts, end]) {
    if (to <= from) continue;
    // Within a stretch between two cuts the use per instant is constant.
    const use = (rate * (to - from)) / DAY_MS + expectedIn(windows, line, from, to);
    if (use >= left) return (from - now + ((to - from) * left) / use) / DAY_MS;
    left -= use;
    from = to;
  }
  return Infinity;
}

/** The anomaly of `line` on `day`, or null: a high day no window explains. */
export function anomalyOf(
  line: QuotaLine,
  day: string,
  used: number | null,
  baseline: number | null,
  windows: readonly WindowRecord[],
): UsageAnomaly | null {
  if (used === null || baseline === null || !isHigh(used, baseline) || explained(windows, line, dayStart(day)))
    return null;
  return { quota: line, day, used, baseline, ratio: round1(used / baseline) };
}

/** The active plan's period of its monthly rows: Paid's billing period, Free's UTC month (R2); null without one. */
export function periodOf(plan: QuotaPlan, usage: UsageDoc): { readonly start: number; readonly end: number } | null {
  if (plan === 'paid') {
    if (usage.billing_period_start == null || usage.billing_period_end == null) return null;
    return { start: dayStart(usage.billing_period_start), end: dayStart(usage.billing_period_end) + DAY_MS };
  }
  if (usage.month === null) return null;
  const start = dayStart(usage.month);
  const date = new Date(start);
  return { start, end: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) };
}

/** What a forecast reads: the line's last complete days (newest first, `used` null where unknown) and its windows. */
export interface ForecastInputs {
  readonly recent: readonly { readonly day: string; readonly used: number | null }[];
  readonly windows: readonly WindowRecord[];
}

/**
 * The forecast of `row` (a monthly row of the active plan, its period `period`) at `now`, from `recent`. Null without
 * RATE_MIN_DAYS known days, a value or an allowance.
 */
export function forecastOf(
  line: QuotaLine,
  row: QuotaRow,
  period: { readonly start: number; readonly end: number },
  { recent, windows }: ForecastInputs,
  now: number,
): Forecast | null {
  if (row.used === null || row.limit <= 0 || now >= period.end) return null;
  let sum = 0;
  let days = 0;
  for (const { day, used } of recent.slice(0, RATE_DAYS)) {
    if (used === null) continue;
    const start = dayStart(day);
    sum += Math.max(0, used - expectedIn(windows, line, start, start + DAY_MS));
    days++;
  }
  if (days < RATE_MIN_DAYS) return null;
  const rate = sum / days;
  const remaining = row.limit - row.used;
  const extra = expectedIn(windows, line, now, period.end);
  const periodDaysLeft = (period.end - now) / DAY_MS;
  const daysLeft = daysUntilOut(windows, line, { remaining, rate }, now, period.end);
  const runsOut = daysLeft < periodDaysLeft;
  const last = windows
    .filter((window) => covers(window, line) && window.ends_at > now && window.ends_at <= period.end)
    .sort((a, b) => b.ends_at - a.ends_at)[0];
  const afterWindow =
    last === undefined
      ? null
      : remaining - (rate * (last.ends_at - now)) / DAY_MS - expectedIn(windows, line, now, last.ends_at);
  return {
    quota: line,
    used: row.used,
    limit: row.limit,
    period_end: utcDay(period.end - DAY_MS),
    period_days_left: round1(periodDaysLeft),
    rate: round1(rate),
    rate_days: days,
    window_extra: round1(extra),
    days_left: runsOut ? round1(daysLeft) : null,
    runs_out: runsOut,
    remaining_at_period_end: round1(remaining - rate * periodDaysLeft - extra),
    window_ends_at: last === undefined ? null : iso(last.ends_at),
    remaining_after_window: afterWindow === null ? null : round1(afterWindow),
    windows: windows.filter((window) => covers(window, line) && window.starts_at <= now && window.ends_at > now).length,
    period_days: round1((period.end - period.start) / DAY_MS),
  };
}

/** The forecasts as the wire carries them (without the period's length). */
export function forecastsView(forecasts: readonly Forecast[]): UsageForecast[] {
  return forecasts.map((forecast) => ({
    quota: forecast.quota,
    used: forecast.used,
    limit: forecast.limit,
    period_end: forecast.period_end,
    period_days_left: forecast.period_days_left,
    rate: forecast.rate,
    rate_days: forecast.rate_days,
    window_extra: forecast.window_extra,
    days_left: forecast.days_left,
    runs_out: forecast.runs_out,
    remaining_at_period_end: forecast.remaining_at_period_end,
    window_ends_at: forecast.window_ends_at,
    remaining_after_window: forecast.remaining_after_window,
    windows: forecast.windows,
  }));
}

/**
 * The brief's headline (dashboard.ops.v1 UsageHeadline): the line that runs out first at its rate, and in how many
 * days. One that lasts to its period's end runs out a full allowance after it, or lasts the next period too (counted
 * as that long); a rate of zero lasts. Durable Object requests first among equals; null without a forecast.
 */
export function headlineOf(
  forecasts: readonly Forecast[],
): { readonly row: string; readonly days_left: number } | null {
  let best: { row: string; days_left: number } | null = null;
  for (const forecast of forecasts) {
    const days =
      forecast.runs_out && forecast.days_left !== null
        ? forecast.days_left
        : forecast.period_days_left +
          (forecast.rate > 0 ? Math.min(forecast.limit / forecast.rate, forecast.period_days) : forecast.period_days);
    if (best === null || days < best.days_left) best = { row: forecast.quota, days_left: round1(days) };
  }
  return best;
}

// ---- windows --------------------------------------------------------------------------------------------------

/** What the owner asks on Home, before Home checks it (addWindow). */
export interface WindowAsk {
  readonly quota: WindowQuota;
  readonly starts_at: number;
  readonly ends_at: number;
  readonly extra: number | null;
}

/**
 * Whether the owner's window may be registered at `now`: a known line or every line; from no earlier than the UTC day
 * WINDOW_PAST_DAYS back to before WINDOW_AHEAD_DAYS ahead; ending after it starts, within WINDOW_MAX_DAYS (one already
 * over explains the days it covered); an extra only for one line, finite and not negative.
 */
export function windowValid(ask: WindowAsk, now: number): boolean {
  const earliest = dayStart(utcDay(now)) - WINDOW_PAST_DAYS * DAY_MS;
  return (
    (ask.quota === ALL_LINES || isQuotaLine(ask.quota)) &&
    Number.isSafeInteger(ask.starts_at) &&
    Number.isSafeInteger(ask.ends_at) &&
    ask.starts_at >= earliest &&
    ask.starts_at < now + WINDOW_AHEAD_DAYS * DAY_MS &&
    ask.ends_at > ask.starts_at &&
    ask.ends_at - ask.starts_at <= WINDOW_MAX_DAYS * DAY_MS &&
    (ask.extra === null || (ask.quota !== ALL_LINES && Number.isFinite(ask.extra) && ask.extra >= 0))
  );
}

export function windowView(window: WindowRecord, now: number): UsageWindow {
  return {
    name: `usageWindows/${window.id}`,
    quota: window.quota === ALL_LINES ? null : window.quota,
    starts_at: iso(window.starts_at),
    ends_at: iso(window.ends_at),
    expected_extra: window.extra,
    via: window.via,
    created_at: iso(window.created_at),
    open: window.ends_at > now,
  };
}

// ---- HomeState's tables ---------------------------------------------------------------------------------------

interface DayRow extends Record<string, SqlStorageValue> {
  quota: string;
  day: string;
  used: number | null;
  read_at: number;
  doc: string;
}

interface WindowRow extends Record<string, SqlStorageValue> {
  id: string;
  quota: string;
  starts_at: number;
  ends_at: number;
  extra: number | null;
  via: string;
  run_id: string | null;
  created_at: number;
}

function dayRecord(row: DayRow): DayRecord {
  const doc = JSON.parse(row.doc) as Pick<DayRecord, 'cum' | 'period' | 'top' | 'cum_top' | 'explained'>;
  return { quota: row.quota as QuotaLine, day: row.day, used: row.used, read_at: row.read_at, ...doc };
}

function windowRecord(row: WindowRow): WindowRecord {
  return {
    id: row.id,
    quota: row.quota as WindowQuota,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    extra: row.extra,
    via: row.via as WindowVia,
    run_id: row.run_id,
    created_at: row.created_at,
  };
}

/** What HomeState holds for a line's history answer (GetUsageHistory), before it adds the forecasts. */
export interface LineHistory {
  readonly days: UsageDay[];
  readonly first_day: string | null;
  readonly windows: UsageWindow[];
}

export type WindowOutcome =
  | { readonly ok: true; readonly window: WindowRecord }
  | { readonly ok: false; readonly code: 'invalid_window' | 'window_limit' };

/** HomeState's usage tables: their writes, reads and pruning; every read counted by the caller's `readRows`. */
export class UsageStore {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;
  private readonly registry: RegistryDef;

  constructor(sql: SqlStorage, readRows: ReadRows, registry: RegistryDef) {
    this.sql = sql;
    this.readRows = readRows;
    this.registry = registry;
  }

  /**
   * Writes the day of `previous`, the last read of its UTC day, once a successful read at `now` of a later day replaces
   * it (HomeState's pollUsage); the rows it wrote. Writing it again writes the same.
   */
  rollover(previous: UsageDoc, now: number): number {
    if (previous.fetched_at === null || previous.day === null || previous.day >= utcDay(now)) return 0;
    const before = new Map(this.daysOn([dayOffset(previous.day, -1)]).map((record) => [record.quota, record]));
    const records = dayRecords(previous, before, this.registry);
    const windows = this.windows();
    for (const record of records) {
      const covered = explained(windows, record.quota, dayStart(record.day));
      this.sql.exec(
        `INSERT INTO usage_days (quota, day, used, read_at, doc) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (quota, day) DO UPDATE SET used = excluded.used, read_at = excluded.read_at, doc = excluded.doc`,
        record.quota,
        record.day,
        record.used,
        record.read_at,
        JSON.stringify({
          cum: record.cum,
          period: record.period,
          top: record.top,
          cum_top: record.cum_top,
          ...(covered ? { explained: true } : {}),
        }),
      );
    }
    return records.length;
  }

  /** The Alarm's retention: days older than HISTORY_DAYS, windows ended more than WINDOW_KEEP_DAYS ago. */
  prune(now: number): void {
    this.sql.exec('DELETE FROM usage_days WHERE day < ?', dayOffset(utcDay(now), -HISTORY_DAYS));
    this.sql.exec('DELETE FROM usage_windows WHERE ends_at < ?', now - WINDOW_KEEP_DAYS * DAY_MS);
  }

  /** Every line's rows of the given days. */
  daysOn(days: readonly string[]): DayRecord[] {
    if (days.length === 0) return [];
    return this.readRows<DayRow>(
      `SELECT quota, day, used, read_at, doc FROM usage_days WHERE day IN (${days.map(() => '?').join(', ')})`,
      ...days,
    ).map(dayRecord);
  }

  /** The windows kept (ended within WINDOW_KEEP_DAYS, open, to come), the latest start first. */
  windows(): WindowRecord[] {
    return this.readRows<WindowRow>(
      'SELECT * FROM usage_windows ORDER BY starts_at DESC, id LIMIT ?',
      WINDOWS_KEPT,
    ).map(windowRecord);
  }

  /**
   * The forecasts and the anomalies at `now` (`usage_forecast`): yesterday's anomalies of every line, and, while the
   * read is fresh, the forecast of each monthly row of the active plan's `rows`, Durable Object requests first.
   */
  forecast(usage: UsageDoc, plan: QuotaPlan, rows: readonly QuotaRow[], fresh: boolean, now: number): ForecastDoc {
    const today = utcDay(now);
    const yesterday = dayOffset(today, -1);
    const recentDays = Array.from({ length: RATE_DAYS }, (_, k) => dayOffset(today, -(k + 1)));
    const base = baselineDays(yesterday);
    const used = new Map<string, number | null>();
    const covered = new Set<string>();
    for (const record of this.daysOn([...new Set([...recentDays, ...base])])) {
      used.set(`${record.quota}:${record.day}`, record.used);
      if (record.explained === true) covered.add(`${record.quota}:${record.day}`);
    }
    const value = (line: QuotaLine, day: string): number | null => used.get(`${line}:${day}`) ?? null;
    const windows = this.windows();
    const ordered: QuotaLine[] = [FIRST_LINE, ...HISTORY_LINES.filter((line) => line !== FIRST_LINE)];
    const anomalies = ordered.flatMap((line) => {
      const found = anomalyOf(
        line,
        yesterday,
        value(line, yesterday),
        baselineOf(base.map((day) => value(line, day))),
        windows,
      );
      return found === null || covered.has(`${line}:${yesterday}`) ? [] : [found];
    });
    const period = periodOf(plan, usage);
    const forecasts =
      !fresh || period === null
        ? []
        : ordered.flatMap((line) => {
            const row = rows.find((candidate) => candidate.id === line && candidate.period === 'monthly');
            const found =
              row === undefined
                ? null
                : forecastOf(
                    line,
                    row,
                    period,
                    { recent: recentDays.map((day) => ({ day, used: value(line, day) })), windows },
                    now,
                  );
            return found === null ? [] : [found];
          });
    return { at: now, day: today, plan, forecasts, anomalies };
  }

  /**
   * One line's history for GetUsageHistory: its complete days of the last `days` UTC days (each judged against its
   * baseline and the windows kept), today so far from `usage` when it is today's, the first day held, and the windows.
   */
  history(line: QuotaLine, days: number, usage: UsageDoc, now: number): LineHistory {
    const today = utcDay(now);
    const from = dayOffset(today, -days);
    const records = this.readRows<DayRow>(
      'SELECT quota, day, used, read_at, doc FROM usage_days WHERE quota = ? AND day >= ? AND day < ? ORDER BY day',
      line,
      dayOffset(from, -7 * BASELINE_WEEKS),
      today,
    ).map(dayRecord);
    const byDay = new Map(records.map((record) => [record.day, record]));
    const windows = this.windows();
    const out: UsageDay[] = [];
    for (const record of records) {
      if (record.day < from) continue;
      const baseline = baselineOf(baselineDays(record.day).map((day) => byDay.get(day)?.used ?? null));
      out.push({
        day: record.day,
        used: record.used,
        baseline,
        high: isHigh(record.used, baseline),
        explained: record.explained === true || explained(windows, line, dayStart(record.day)),
        partial: false,
        top: record.top.map(consumerView),
      });
    }
    if (usage.day === today) {
      const before = byDay.get(dayOffset(today, -1));
      const current = dayRecords(
        usage,
        before === undefined ? new Map() : new Map([[line, before]]),
        this.registry,
        false,
      ).find((record) => record.quota === line);
      if (current !== undefined) {
        out.push({
          day: today,
          used: current.used,
          baseline: null,
          high: false,
          explained: explained(windows, line, dayStart(today)),
          partial: true,
          top: current.top.map(consumerView),
        });
      }
    }
    const first =
      this.readRows<{ day: string | null }>('SELECT min(day) AS day FROM usage_days WHERE quota = ?', line)[0]?.day ??
      null;
    return { days: out, first_day: first, windows: windows.map((window) => windowView(window, now)) };
  }

  /** The windows open or still to come at `now`. */
  openCount(now: number): number {
    return this.readRows<{ n: number }>('SELECT count(*) AS n FROM usage_windows WHERE ends_at > ?', now)[0]?.n ?? 0;
  }

  /** Registers a window (the owner's checked by windowValid first); WINDOWS_OPEN_MAX open or to come at most. */
  add(window: WindowRecord, now: number): WindowOutcome {
    if (this.openCount(now) >= WINDOWS_OPEN_MAX) return { ok: false, code: 'window_limit' };
    // The oldest ended windows make room: the table keeps WINDOWS_KEPT rows (the open ones are fewer).
    const kept = this.readRows<{ n: number }>('SELECT count(*) AS n FROM usage_windows')[0]?.n ?? 0;
    if (kept >= WINDOWS_KEPT) {
      this.sql.exec(
        'DELETE FROM usage_windows WHERE id IN (SELECT id FROM usage_windows WHERE ends_at <= ? ORDER BY ends_at, id LIMIT ?)',
        now,
        kept - WINDOWS_KEPT + 1,
      );
    }
    this.sql.exec(
      'INSERT INTO usage_windows (id, quota, starts_at, ends_at, extra, via, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      window.id,
      window.quota,
      window.starts_at,
      window.ends_at,
      window.extra,
      window.via,
      window.run_id,
      window.created_at,
    );
    // The days already written that it overlaps stay explained after it is gone (DayRecord.explained).
    this.sql.exec(
      "UPDATE usage_days SET doc = json_set(doc, '$.explained', json('true')) WHERE day >= ? AND day <= ? AND (? = ? OR quota = ?)",
      utcDay(window.starts_at),
      utcDay(window.ends_at - 1),
      window.quota,
      ALL_LINES,
      window.quota,
    );
    return { ok: true, window };
  }

  /** The window `id`, or null. */
  get(id: string): WindowRecord | null {
    const row = this.readRows<WindowRow>('SELECT * FROM usage_windows WHERE id = ?', id)[0];
    return row === undefined ? null : windowRecord(row);
  }

  /** The window registered by the run `runId`, or null. */
  byRun(runId: string): WindowRecord | null {
    const row = this.readRows<WindowRow>('SELECT * FROM usage_windows WHERE run_id = ?', runId)[0];
    return row === undefined ? null : windowRecord(row);
  }

  /**
   * Ends the open window `id` at `now`: one under way ends now, its extra cut to the part it lasted; one still to come
   * is removed (null). An ended or unknown one is 'not_found'.
   */
  end(id: string, now: number): { readonly ok: true; readonly window: WindowRecord | null } | { readonly ok: false } {
    const window = this.get(id);
    if (window === null || window.ends_at <= now) return { ok: false };
    if (window.starts_at >= now) {
      this.sql.exec('DELETE FROM usage_windows WHERE id = ?', id);
      return { ok: true, window: null };
    }
    const extra =
      window.extra === null
        ? null
        : round1((window.extra * (now - window.starts_at)) / (window.ends_at - window.starts_at));
    this.sql.exec('UPDATE usage_windows SET ends_at = ?, extra = ? WHERE id = ?', now, extra, id);
    return { ok: true, window: { ...window, ends_at: now, extra } };
  }
}

function consumerView(consumer: Consumer): UsageConsumer {
  return 'app' in consumer
    ? { app: consumer.app, name: null, value: consumer.value }
    : { app: null, name: consumer.name, value: consumer.value };
}

/** The line an item names for Home's operation `usage_window`: a Cloudflare item of a line (`<line>_<suffix>`), else every line. */
export function lineOfItem(item: { readonly app: string; readonly code: string } | null): WindowQuota {
  if (item === null || item.app !== 'cloudflare') return ALL_LINES;
  const line = HISTORY_LINES.find((candidate) => item.code.startsWith(`${candidate}_`));
  return line ?? ALL_LINES;
}

/**
 * Where Home's operation `usage_window` run at `now` from `item` starts its window: from a line's anomaly item (the high
 * day before, `<line>_anomaly`) at that UTC day's start, so the window explains the day the item is about and the item
 * clears; else now. No other usage item clears by a window: an exhaustion item only counts it, and the `_high` items
 * read the allowance itself.
 */
export function windowStartOf(item: { readonly app: string; readonly code: string } | null, now: number): number {
  const line = lineOfItem(item);
  return line !== ALL_LINES && item?.code === `${line}_anomaly` ? dayStart(dayOffset(utcDay(now), -1)) : now;
}

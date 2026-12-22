// How many messages or deliveries each local day has, or each hour of a short stretch (mailhero.ui.v2 SummarizeMessages
// and SummarizeDeliveries): the chart over a list, so it counts under the list's own restrictions (messageConditions,
// deliveryConditions). The days start at the oldest row kept, whatever the restrictions: the chart keeps its width from
// one search to the next.
import { zoneFormat, zoneModifier, zoneSegments } from '@ziyixi/proto/time-zone';
import type { Env } from './types.ts';
import { first, now, rows, type Conditions } from './api-common.ts';
import { deliveryConditions, type DeliveryFilter } from './api-deliveries.ts';
import { inZone, type DeliveryRange } from './api-delivery-stats.ts';
import { messageConditions, type MessageFilter } from './api-messages.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The days a summary goes back at most. */
export const SUMMARY_DAYS = 1000;

/** Where the days start (ISO; null while nothing is kept), and the days that have a row, oldest first. */
export interface DaySummary<T> {
  start: string | null;
  days: Array<T & { day: string }>;
}
/** An hour that has a row, with when it begins (ISO). */
export type HourCounts<T> = T & { start: string };
/** A statement's parts: the rows' time, what to count of them, and where they come from. */
interface Source extends Conditions {
  column: string;
  counts: string;
  from: string;
}

/**
 * The counts of `source` by local day from `oldest` to today: one statement, which reads each row that matches once.
 * `since` is the rows' time as the start is compared with it.
 */
async function byDay<T extends object>(
  env: Env,
  timeZone: string,
  oldest: string | null,
  source: Source & { since: string },
): Promise<DaySummary<T>> {
  const format = inZone(() => zoneFormat(timeZone));
  if (oldest === null) return { start: null, days: [] };
  const toMS = Date.parse(now());
  const fromMS = Math.min(Math.max(Date.parse(oldest), toMS - SUMMARY_DAYS * DAY_MS), toMS);
  // A sample a day: the range is years, and no zone changes its offset twice within a day.
  const zone = inZone(() => zoneSegments(format, fromMS, toMS, DAY_MS));
  const start = new Date(fromMS).toISOString();
  const binds: unknown[] = [];
  const modifier = zoneModifier(zone, {
    fromMS,
    toMS,
    column: source.column,
    instant: (ms) => new Date(ms).toISOString(),
    bind: (value) => {
      binds.push(value);
      return '?';
    },
  });
  const days = await rows<T & { day: string }>(
    env,
    `SELECT strftime('%Y-%m-%d',${source.column},${modifier}) day,${source.counts} FROM ${source.from}
    WHERE ${[...source.conditions, `${source.since}>=?`].join(' AND ')} GROUP BY day ORDER BY day`,
    ...binds,
    ...source.binds,
    start,
  );
  return { start, days };
}

/** The counts of `source` by hour, counted from the start of the range: it reads the range's own rows only. */
async function byHour<T extends object>(
  env: Env,
  { from, to, fromMS }: DeliveryRange,
  source: Source,
): Promise<Array<HourCounts<T>>> {
  const hours = await rows<T & { hour: number }>(
    env,
    `SELECT CAST((unixepoch(${source.column})-?)/3600 AS INTEGER) hour,${source.counts} FROM ${source.from}
    WHERE ${[...source.conditions, `${source.column}>=?`, `${source.column}<?`].join(' AND ')}
    GROUP BY hour ORDER BY hour`,
    fromMS / 1000,
    ...source.binds,
    from,
    to,
  );
  return hours.map((row) => ({ ...row, start: new Date(fromMS + row.hour * HOUR_MS).toISOString() }));
}

const messageSource = (filter: MessageFilter): Source => ({
  column: 'm.received_at',
  counts: 'count(*) count',
  from: 'messages m',
  ...messageConditions(filter),
});

/** The messages of each day that match a filter of ListMessages. */
export async function messageDays(
  env: Env,
  filter: MessageFilter,
  timeZone: string,
): Promise<DaySummary<{ count: number }>> {
  const oldest = await first<{ at: string }>(
    env,
    `SELECT received_at at FROM messages WHERE origin='cloudflare' ORDER BY received_at LIMIT 1`,
  );
  return byDay(env, timeZone, oldest?.at ?? null, { ...messageSource(filter), since: 'm.received_at' });
}

/** The messages of each hour of `range` that match a filter of ListMessages. */
export const messageHours = (env: Env, filter: MessageFilter, range: DeliveryRange) =>
  byHour<{ count: number }>(env, range, messageSource(filter));

/** Deliveries by the state they are in now. */
export interface DeliveryCounts {
  delivered: number;
  waiting: number;
  failed: number;
  cancelled: number;
}

function deliverySource(filter: DeliveryFilter): Source {
  const { join, ...where } = deliveryConditions(filter);
  return {
    column: 'd.created_at',
    counts: `sum(d.state='delivered') delivered,sum(d.state IN('pending','sending','retry_wait')) waiting,
    sum(d.state='failed') failed,sum(d.state='cancelled') cancelled`,
    from: `deliveries d JOIN messages m ON m.id=d.message_id${join}`,
    ...where,
  };
}

/** The deliveries made on each day that match a filter of ListDeliveries. */
export async function deliveryDays(
  env: Env,
  filter: DeliveryFilter,
  timeZone: string,
): Promise<DaySummary<DeliveryCounts>> {
  const oldest = await first<{ at: string | null }>(env, 'SELECT min(created_at) at FROM deliveries');
  // The unary plus keeps the start from the index by time: over (nearly) every row a scan of the table is faster.
  return byDay(env, timeZone, oldest?.at ?? null, { ...deliverySource(filter), since: '+d.created_at' });
}

/** The deliveries made in each hour of `range` that match a filter of ListDeliveries. */
export const deliveryHours = (env: Env, filter: DeliveryFilter, range: DeliveryRange) =>
  byHour<DeliveryCounts>(env, range, deliverySource(filter));

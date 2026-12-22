// The delivery dashboard's numbers (mailhero.ui.v2 SummarizeDeliveryAttempts) and the time ranges of its drill-down
// (ListDeliveries' attempt filter): attempts that ended within a range, by outcome, in hours or days of a time zone.
import {
  localStart,
  offsetModifier,
  segmentAt,
  segmentOffset,
  segmentStart,
  TimeZoneError,
  zoneFormat,
  zoneModifier,
  zoneSegments,
} from '@ziyixi/proto/time-zone';
import type { Env } from './types.ts';
import { bad, rows } from './api-common.ts';
import { HttpError } from './security.ts';
import { RESULT_SQL } from './api-deliveries.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
// The largest clock change in tzdata (Antarctica/Troll, +00 <-> +02): N local
// days across a fall-back last up to N days plus this much real time.
export const DST_SLACK = 2 * HOUR;

export type DeliveryBucket = 'hour' | 'day';
export type DeliveryRange = { from: string; to: string; fromMS: number; toMS: number };

// maxDays counts local calendar days; the slack admits a range whose local
// days include a DST fall-back.
export function deliveryRange(fromMS: number, toMS: number, maxDays = 90, slack = DST_SLACK): DeliveryRange {
  if (!(toMS > fromMS && toMS - fromMS <= maxDays * DAY + slack))
    bad(`时间范围必须大于 0 且不超过 ${maxDays} 天`, 'invalid_time_range');
  return { from: new Date(fromMS).toISOString(), to: new Date(toMS).toISOString(), fromMS, toMS };
}

/** Runs `read` with the zone's helpers (proto/ts/time-zone.ts); a zone they refuse has a code of its own, so the
 * dashboard falls back to UTC instead of failing. */
export function inZone<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof TimeZoneError) throw new HttpError(400, 'invalid_time_zone', '时区无效');
    throw error;
  }
}

/** The attempts of each result in a range. */
export type Counts = { succeeded: number; retried: number; failed: number; unknown: number };
const zero = (): Counts => ({ succeeded: 0, retried: 0, failed: 0, unknown: 0 });

/** What SummarizeDeliveryAttempts asks for: an exact range (ISO instants), the buckets' length and an IANA zone. */
export interface StatsQuery {
  from: string;
  to: string;
  bucket: DeliveryBucket;
  tz: string;
}

/** SummarizeDeliveryAttempts' answer: the range, the totals and each bucket's counts. */
export interface DeliveryStats {
  from: string;
  to: string;
  bucket: DeliveryBucket;
  time_zone: string;
  totals: Counts;
  buckets: Array<Counts & { start: string; end: string }>;
}

export async function deliveryStats(env: Env, query: StatsQuery): Promise<DeliveryStats> {
  const { bucket, tz } = query;
  const range = deliveryRange(Date.parse(query.from), Date.parse(query.to), bucket === 'hour' ? 7 : 90);
  const zone = inZone(() => zoneSegments(zoneFormat(tz), range.fromMS - 2 * DAY, range.toMS));
  const firstSegment = segmentAt(zone, range.fromMS),
    lastSegment = segmentAt(zone, range.toMS - 1);
  const binds: unknown[] = [range.from, range.to];
  const modifier = zoneModifier(zone, {
    ...range,
    column: 'a.finished_at',
    instant: (ms) => new Date(ms).toISOString(),
    bind: (value) => `?${binds.push(value)}`,
  });
  // An hour key carries its offset, so a repeated fall-back hour stays two buckets.
  const key =
    bucket === 'hour'
      ? `strftime('%Y-%m-%dT%H',a.finished_at,${modifier})||'|'||${modifier}`
      : `strftime('%Y-%m-%d',a.finished_at,${modifier})`;
  const grouped = await rows<Counts & { bucket: string }>(
    env,
    `SELECT ${key} bucket,
    sum(${RESULT_SQL.SUCCEEDED}) succeeded,
    sum(${RESULT_SQL.RETRIED}) retried,
    sum(${RESULT_SQL.FAILED}) failed,
    sum(${RESULT_SQL.UNKNOWN}) unknown
    FROM delivery_attempts a JOIN deliveries d ON d.event_id=a.event_id
    JOIN messages m ON m.id=d.message_id
    WHERE a.finished_at>=?1 AND a.finished_at<?2 AND m.origin='cloudflare'
      AND a.outcome IN('delivered','retryable','rejected','failed','interrupted')
    GROUP BY bucket ORDER BY bucket`,
    ...binds,
  );
  const totals = zero(),
    byBucket = new Map<string, Counts>();
  // Each group has at least one attempt, so each sum is an integer, never NULL.
  for (const { bucket: key, succeeded, retried, failed, unknown } of grouped) {
    const counts = { succeeded, retried, failed, unknown };
    byBucket.set(key, counts);
    for (const field of ['succeeded', 'retried', 'failed', 'unknown'] as const) totals[field] += counts[field];
  }
  const starts: Array<{ at: number; key: string }> = [];
  const wall = (ms: number) => ms + segmentOffset(zone, segmentAt(zone, ms)) * 1000;
  if (bucket === 'day') {
    for (
      let day = Math.floor(wall(range.fromMS) / DAY), last = Math.floor(wall(range.toMS - 1) / DAY);
      day <= last;
      day++
    ) {
      starts.push({ at: localStart(zone, day * DAY), key: new Date(day * DAY).toISOString().slice(0, 10) });
    }
  } else {
    // Local hour boundaries inside each segment, plus the segment start itself.
    for (let index = firstSegment; index <= lastSegment; index++) {
      const offset = segmentOffset(zone, index) * 1000,
        end = Math.min(segmentStart(zone, index + 1), range.toMS);
      let at =
        index === firstSegment
          ? Math.max(segmentStart(zone, index), Math.floor((range.fromMS + offset) / HOUR) * HOUR - offset)
          : segmentStart(zone, index);
      for (; at < end; at = Math.floor((at + offset) / HOUR) * HOUR + HOUR - offset) {
        starts.push({
          at,
          key: `${new Date(at + offset).toISOString().slice(0, 13)}|${offsetModifier(segmentOffset(zone, index))}`,
        });
      }
    }
  }
  const buckets = starts.map(({ at, key }, index) => {
    const counts = byBucket.get(key) ?? zero();
    byBucket.delete(key);
    return {
      start: new Date(at).toISOString(),
      end: new Date(starts[index + 1]?.at ?? range.toMS).toISOString(),
      ...counts,
    };
  });
  return { from: range.from, to: range.to, bucket, time_zone: tz, totals, buckets };
}

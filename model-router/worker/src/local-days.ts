/**
 * The days of a reader's time zone, for a query that adds calls up by day: when a stretch of days begins, and as SQL
 * the beginning of the day a call is on.
 */
import {
  localStart,
  segmentAt,
  segmentOffset,
  segmentStart,
  TimeZoneError,
  zoneFormat,
  zoneSegments,
  type ZoneSegments,
} from '@ziyixi/proto/time-zone';
import { invalid } from './errors.ts';

const DAY = 86_400_000;

export interface LocalDays {
  /** When the first of the days began. */
  from: number;
  /** SQL for when the day of `started_ms` began, or the clock change on that day it came after. */
  start: string;
}

function segmentsOf(zone: string, from: number, to: number): ZoneSegments {
  try {
    return zoneSegments(zoneFormat(zone), from, to);
  } catch (error) {
    if (error instanceof TimeZoneError) invalid('INVALID_TIME_ZONE', 'Name a known IANA time zone.');
    throw error;
  }
}

/** The last `days` days of `zone` (UTC when empty), the one `now` is on included. */
export function localDays(zone: string, days: number, now: number): LocalDays {
  const segments = segmentsOf(zone || 'UTC', now - (days + 1) * DAY, now);
  const ahead = (index: number) => segmentOffset(segments, index) * 1000;
  const last = segmentAt(segments, now);
  const today = Math.floor((now + ahead(last)) / DAY);
  const earlier = Array.from(
    { length: last },
    (_, index) => ` WHEN started_ms < ${String(segmentStart(segments, index + 1))} THEN ${String(ahead(index))}`,
  );
  const shift = earlier.length === 0 ? String(ahead(last)) : `CASE${earlier.join('')} ELSE ${String(ahead(last))} END`;
  return {
    from: localStart(segments, (today - days + 1) * DAY),
    start: `((started_ms + (${shift})) / ${String(DAY)}) * ${String(DAY)} - (${shift})`,
  };
}

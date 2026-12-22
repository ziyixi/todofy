import {
  SummarizeDeliveryAttemptsRequest_Granularity as Granularity,
  type SummarizeDeliveryAttemptsResponse,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import type { AttemptResult } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { api, ApiError, timestamp } from '../api/client';
import { resultName } from './attemptResults';
import { zoneAbbreviation } from './UI';

/** The time ranges the 投递 page counts attempts in, and how it names them. */

export const PERIODS = [
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'custom', label: '自选' },
] as const;
export type Period = (typeof PERIODS)[number]['value'];

export interface Window {
  readonly from: string;
  readonly to: string;
  readonly bucket: 'hour' | 'day';
  readonly tz: string;
}

const DAY = 86_400_000;

// Windows, labels and the API buckets all follow one zone: the browser's, read
// again for every window, or UTC when the Worker cannot use it. Date's local
// methods follow the browser zone, so a UTC fallback uses the UTC methods; the
// local Date constructor resolves a midnight that DST skips to its first valid
// instant, like the API does.
export function browserZone(): string | null {
  // The Worker's checks: an offset such as "+03:00" or "Etc/Unknown" is refused.
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone || zone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(zone) || zone === 'Etc/Unknown') return null;
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}
export const zoneRefusal = (error: unknown) => error instanceof ApiError && error.reason === 'INVALID_TIME_ZONE';

function dateOf(ms: number, tz: string): [number, number, number] {
  const date = new Date(ms);
  return tz === 'UTC'
    ? [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
    : [date.getFullYear(), date.getMonth() + 1, date.getDate()];
}
export function localDate(ms: number, tz: string): string {
  const [year, month, day] = dateOf(ms, tz);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
export function localHour(ms: number, tz: string): number {
  const date = new Date(ms);
  return tz === 'UTC' ? date.getUTCHours() : date.getHours();
}
function localMidnight(year: number, month: number, day: number, tz: string): number {
  return tz === 'UTC' ? Date.UTC(year, month - 1, day) : new Date(year, month - 1, day).getTime();
}
export function daysAgo(now: number, days: number, tz: string): number {
  const [year, month, day] = dateOf(now, tz);
  return localMidnight(year, month, day - days, tz);
}
function dateParts(value: string, tz: string): [number, number, number] | null {
  const parts = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!parts) return null;
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  return localDate(localMidnight(year, month, day, tz), tz) === value ? [year, month, day] : null;
}

export function customWindow(
  fromDate: string,
  toDate: string,
  tz: string,
): { value: Window | null; error: string | null } {
  const from = dateParts(fromDate, tz),
    last = dateParts(toDate, tz);
  if (from === null || last === null) return { value: null, error: '请选择有效的开始和结束日期。' };
  // Count calendar days, so 23- and 25-hour DST days do not shift the limit.
  const days = (Date.UTC(last[0], last[1] - 1, last[2]) - Date.UTC(from[0], from[1] - 1, from[2])) / DAY + 1;
  if (days < 1) return { value: null, error: '结束日期不能早于开始日期。' };
  if (days > 90) return { value: null, error: '一次最多查看 90 天。' };
  return {
    value: {
      from: new Date(localMidnight(...from, tz)).toISOString(),
      to: new Date(localMidnight(last[0], last[1], last[2] + 1, tz)).toISOString(),
      bucket: 'day',
      tz,
    },
    error: null,
  };
}

export function presetWindow(period: Exclude<Period, 'custom'>, now: number, tz: string): Window {
  if (period === '24h')
    return { from: new Date(now - DAY).toISOString(), to: new Date(now).toISOString(), bucket: 'hour', tz };
  const days = period === '7d' ? 7 : 30;
  return {
    from: new Date(daysAgo(now, days - 1, tz)).toISOString(),
    to: new Date(now).toISOString(),
    bucket: 'day',
    tz,
  };
}

/** The last seven dates by hour. The API counts at most seven times 24 hours, one short of a week with a 25-hour day. */
export function weekByHour(now: number, tz: string): Window {
  const from = Math.max(daysAgo(now, 6, tz), now - 7 * DAY);
  return { from: new Date(from).toISOString(), to: new Date(now).toISOString(), bucket: 'hour', tz };
}

/** One date of `tz` by hour, up to now; null for a value that is no date or has not begun. */
export function dayByHour(date: string, now: number, tz: string): Window | null {
  const parts = dateParts(date, tz);
  if (parts === null) return null;
  const [year, month, day] = parts;
  const from = localMidnight(year, month, day, tz);
  const to = Math.min(localMidnight(year, month, day + 1, tz), now);
  if (from >= to) return null;
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucket: 'hour', tz };
}

/** Labels use the zone the API bucketed in, never whatever zone is current now. */
export function bucketLabel(value: string, bucket: Window['bucket'], timeZone: string, full = false): string {
  const options: Intl.DateTimeFormatOptions = { timeZone, month: 'numeric', day: 'numeric' };
  if (full) options.year = 'numeric';
  if (bucket === 'hour') {
    options.hour = '2-digit';
    options.hourCycle = 'h23';
  }
  const date = new Date(value),
    label = new Intl.DateTimeFormat('zh-CN', options).format(date);
  // The abbreviation tells the two buckets of a repeated fall-back hour apart.
  return full && bucket === 'hour' ? `${label} ${zoneAbbreviation(date, timeZone)}` : label;
}

/** SummarizeDeliveryAttempts of `window`: the attempts by result, by hour or day of its zone. */
export function deliveryStats(window: Window): Promise<SummarizeDeliveryAttemptsResponse> {
  return api.summarizeDeliveryAttempts({
    parent: 'deliveries/-',
    startTime: timestamp(window.from),
    endTime: timestamp(window.to),
    granularity: window.bucket === 'hour' ? Granularity.HOUR : Granularity.DAY,
    timeZone: window.tz,
  });
}
export const statsQuery = (window: Window) => ({
  queryKey: ['delivery-stats', window.from, window.to, window.bucket, window.tz],
  queryFn: () => deliveryStats(window),
  staleTime: 300_000,
});

/** Labels follow what the Worker bucketed by, as they follow its zone. */
export function granularityOf(stats: SummarizeDeliveryAttemptsResponse): Window['bucket'] {
  return stats.granularity === Granularity.HOUR ? 'hour' : 'day';
}

/** The deliveries with an attempt of `result` that ended within the range. */
export function drilldown(result: AttemptResult, from: string, to: string): string {
  return `/deliveries?${new URLSearchParams({ attempt_result: resultName(result), from, to }).toString()}`;
}

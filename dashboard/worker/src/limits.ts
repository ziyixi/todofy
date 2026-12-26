/**
 * The allowances of Cloudflare Workers Paid ($5 a month) that Home measures (docs/limits.md, checked 2026-11-24 against
 * the linked Cloudflare pages; test/limits.test.ts keeps that table and these values equal). They are account-wide:
 * other Workers, databases, buckets and AI models count too. "GB" is taken as 10^9 bytes (the docs do not say; decimal
 * is the smaller, more cautious limit).
 */
import type { QuotaPeriod, QuotaResource, QuotaRow, QuotaUnit } from './api-types.ts';
import { MINUTE_MS, utcDay } from './time.ts';

export interface Allowance {
  /** `monthly`: the billing period, R2's operations included. */
  readonly period: QuotaPeriod;
  readonly unit: QuotaUnit;
  readonly limit: number;
  readonly source: string;
}

const WORKERS_PRICING = 'https://developers.cloudflare.com/workers/platform/pricing/';
const D1_PRICING = 'https://developers.cloudflare.com/d1/platform/pricing/';
const D1_LIMITS = 'https://developers.cloudflare.com/d1/platform/limits/';
const DO_PRICING = 'https://developers.cloudflare.com/durable-objects/platform/pricing/';
const DO_LIMITS = 'https://developers.cloudflare.com/durable-objects/platform/limits/';
const R2_PRICING = 'https://developers.cloudflare.com/r2/pricing/';
const AI_PRICING = 'https://developers.cloudflare.com/workers-ai/platform/pricing/';

export const GB = 1_000_000_000;

export const ALLOWANCES: Readonly<Record<QuotaResource, Allowance>> = {
  workers_requests: { period: 'monthly', unit: 'requests', limit: 10_000_000, source: WORKERS_PRICING },
  workers_cpu_ms: { period: 'monthly', unit: 'milliseconds', limit: 30_000_000, source: WORKERS_PRICING },
  d1_rows_read: { period: 'monthly', unit: 'rows', limit: 25_000_000_000, source: D1_PRICING },
  d1_rows_written: { period: 'monthly', unit: 'rows', limit: 50_000_000, source: D1_PRICING },
  do_requests: { period: 'monthly', unit: 'requests', limit: 1_000_000, source: DO_PRICING },
  do_duration: { period: 'monthly', unit: 'gb_seconds', limit: 400_000, source: DO_PRICING },
  do_rows_read: { period: 'monthly', unit: 'rows', limit: 25_000_000_000, source: DO_PRICING },
  do_rows_written: { period: 'monthly', unit: 'rows', limit: 50_000_000, source: DO_PRICING },
  ai_neurons: { period: 'daily', unit: 'neurons', limit: 10_000, source: AI_PRICING },
  r2_class_a: { period: 'monthly', unit: 'operations', limit: 1_000_000, source: R2_PRICING },
  r2_class_b: { period: 'monthly', unit: 'operations', limit: 10_000_000, source: R2_PRICING },
  d1_storage: { period: 'storage', unit: 'bytes', limit: 5 * GB, source: D1_LIMITS },
  d1_database_max: { period: 'storage', unit: 'bytes', limit: 10 * GB, source: D1_LIMITS },
  do_storage: { period: 'storage', unit: 'bytes', limit: 5 * GB, source: DO_LIMITS },
  r2_storage: { period: 'storage', unit: 'bytes', limit: 10 * GB, source: R2_PRICING },
};

/** Every measured allowance, in the order of the quota rows. */
export const QUOTA_ORDER = Object.keys(ALLOWANCES) as readonly QuotaResource[];

/**
 * The lines the usage history measures by the clock rather than the billing period (usage-history.ts): the UTC day's own
 * use, or, for R2's operations, the calendar month's total so far. Workers CPU has only the billing period's total.
 */
export const DAY_LINES = {
  workers_requests: 'daily',
  d1_rows_read: 'daily',
  d1_rows_written: 'daily',
  do_requests: 'daily',
  do_duration: 'daily',
  do_rows_read: 'daily',
  do_rows_written: 'daily',
  ai_neurons: 'daily',
  r2_class_a: 'monthly',
  r2_class_b: 'monthly',
} as const satisfies Partial<Record<QuotaResource, QuotaPeriod>>;

/**
 * Memory of a Durable Object for duration billing. DO pricing's worked examples compute
 * "1,000,000 seconds * 128 MB / 1 GB = 128,000 GB-s", i.e. a factor of 0.128 (decimal GB).
 */
export const DO_DURATION_GB = 0.128;

/** Usage older than this (or of another UTC day) is not fresh. */
export const USAGE_FRESH_MS = 90 * MINUTE_MS;

/** Whether usage read at `fetched_at`, of the UTC day `day`, still says how much is used at `now`. */
export function usageFresh(
  usage: { readonly fetched_at: number | null; readonly day: string | null } | null,
  now: number,
): boolean {
  if (usage === null || usage.fetched_at === null || usage.day !== utcDay(now)) return false;
  return now - usage.fetched_at <= USAGE_FRESH_MS && now >= usage.fetched_at - 5 * MINUTE_MS;
}

/**
 * Whether `row` uses at least `percent` % of its allowance. Compared on the measured value, never on the
 * displayed `percent` (rounded to 0.1): 79.95 % shows as 80 but is below the 80 % threshold.
 */
export function reachesPercent(row: Pick<QuotaRow, 'used' | 'limit'>, percent: number): boolean {
  return row.used !== null && row.limit > 0 && row.used * 100 >= row.limit * percent;
}

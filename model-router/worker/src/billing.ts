/**
 * The Anthropic bill (docs/design.md "Anthropic bill"): with the optional secret ANTHROPIC_ADMIN_KEY (an
 * organization-scoped Console key, put through the GitHub secret MODEL_ROUTER_ANTHROPIC_ADMIN_KEY), RouterEngine asks
 * the Usage and Cost Analytics API for the current UTC month's cost at most every BILLING_REFRESH_MS, and Ops reports it
 * beside Router's own estimate. Only the month's total in cents and the API's freshness are kept: no request, key or
 * model detail. Nothing here limits spending: ANTHROPIC_MONTHLY_LIMIT_USD and the Console's own limit do.
 */
export const BILLING_URL = 'https://api.anthropic.com/v1/organizations/analytics/cost';
export const BILLING_VERSION = '2026-10-21';
export const BILLING_BETA = 'analytics-usage-cost-2026-08-24';
export const BILLING_STORAGE_KEY = 'anthropic-billing';
export const BILLING_TIMEOUT_MS = 10_000;
/** A success is reused this long; the API itself refreshes within about 4 hours (up to 24). */
export const BILLING_REFRESH_MS = 6 * 3_600_000;
/** After a failure the next attempt waits this long, so a refused key costs one request an hour. */
export const BILLING_RETRY_MS = 3_600_000;

const KEY = /^sk-ant-[A-Za-z0-9_-]{16,300}$/;
const AMOUNT = /^\d{1,12}(?:\.\d{1,12})?$/;

export interface BilledMonth {
  /** The UTC month, `YYYY-MM`. */
  readonly month: string;
  /** Cost after discounts and before credits, in cents, as the API reported it. */
  readonly cents: number;
  /** The API's `data_refreshed_at` in ms; null when it had no data for the month yet. */
  readonly refreshedMs: number | null;
  readonly checkedMs: number;
}

export interface BillingDoc {
  readonly last: BilledMonth | null;
  /** The latest attempt's failure, cleared by a success: an HTTP status, `network`, `timeout` or `invalid`. */
  readonly failure: { readonly atMs: number; readonly reason: string } | null;
}

export const NO_BILLING: BillingDoc = { last: null, failure: null };

/** The admin key the deployment holds, or null when billing is off. */
export function billingKey(env: { readonly ANTHROPIC_ADMIN_KEY?: unknown }): string | null {
  const key = typeof env.ANTHROPIC_ADMIN_KEY === 'string' ? env.ANTHROPIC_ADMIN_KEY.trim() : '';
  return KEY.test(key) ? key : null;
}

export function utcMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** Whether `doc` is due for another request at `now`. */
export function billingDue(doc: BillingDoc, now: number): boolean {
  if (doc.failure !== null && now - doc.failure.atMs < BILLING_RETRY_MS) return false;
  const last = doc.last;
  return last === null || last.month !== utcMonth(now) || now - last.checkedMs >= BILLING_REFRESH_MS;
}

/** The request for the month to date: no grouping, no time buckets and no page size, so the API answers one total row. */
export function billingRequest(key: string, now: number): Request {
  const date = new Date(now);
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
  const url = `${BILLING_URL}?starting_at=${encodeURIComponent(start)}`;
  return new Request(url, {
    headers: {
      'x-api-key': key,
      'anthropic-version': BILLING_VERSION,
      'anthropic-beta': BILLING_BETA,
      'user-agent': 'model-router (personal)',
    },
  });
}

/** The month's cents from a response body, or null when it is not the documented shape. */
export function parseBilling(body: unknown): { cents: number; refreshedMs: number | null } | null {
  if (typeof body !== 'object' || body === null || !('data' in body) || !Array.isArray(body.data)) return null;
  let cents = 0;
  for (const row of body.data as unknown[]) {
    const cost = typeof row === 'object' && row !== null && 'cost' in row ? row.cost : null;
    const amount = typeof cost === 'object' && cost !== null && 'amount' in cost ? cost.amount : null;
    const currency = typeof cost === 'object' && cost !== null && 'currency' in cost ? cost.currency : 'USD';
    if (typeof amount !== 'string' || !AMOUNT.test(amount) || currency !== 'USD') return null;
    cents += Number(amount);
  }
  const refreshed = 'data_refreshed_at' in body ? body.data_refreshed_at : null;
  const refreshedMs = typeof refreshed === 'string' ? Date.parse(refreshed) : null;
  if (refreshedMs !== null && !Number.isFinite(refreshedMs)) return null;
  return { cents: Math.round(cents * 100) / 100, refreshedMs };
}

/** One attempt: the next document. It never throws and never records the key or the body. */
export async function refreshBilling(doc: BillingDoc, key: string, now: number, fetcher: typeof fetch): Promise<BillingDoc> {
  const fail = (reason: string): BillingDoc => ({ last: doc.last, failure: { atMs: now, reason } });
  let response: Response;
  try {
    response = await fetcher(billingRequest(key, now), { signal: AbortSignal.timeout(BILLING_TIMEOUT_MS) });
  } catch (error) {
    return fail(error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network');
  }
  if (!response.ok) {
    await response.body?.cancel();
    return fail(String(response.status));
  }
  let parsed: ReturnType<typeof parseBilling>;
  try {
    parsed = parseBilling(await response.json());
  } catch {
    parsed = null;
  }
  if (parsed === null) return fail('invalid');
  return { last: { month: utcMonth(now), cents: parsed.cents, refreshedMs: parsed.refreshedMs, checkedMs: now }, failure: null };
}

/**
 * Ops counters: the month's billed USD and the data's age while the last success is this month's, and
 * `anthropic_billing_failed` (1) while the latest attempt failed, with `anthropic_billing_status` naming the HTTP
 * status when the API answered one (401 or 403 is a key without Admin API access). None while billing is off.
 */
export function billingCounters(doc: BillingDoc, now: number): Record<string, number> {
  const counters: Record<string, number> = {};
  const last = doc.last;
  if (last !== null && last.month === utcMonth(now)) {
    counters['anthropic_billed_month_usd'] = Math.round(last.cents) / 100;
    if (last.refreshedMs !== null) counters['anthropic_billed_age_hours'] = Math.max(0, Math.floor((now - last.refreshedMs) / 3_600_000));
  }
  if (doc.failure !== null) {
    counters['anthropic_billing_failed'] = 1;
    const status = /^[1-5][0-9]{2}$/.test(doc.failure.reason) ? Number(doc.failure.reason) : null;
    if (status !== null) counters['anthropic_billing_status'] = status;
  }
  return counters;
}

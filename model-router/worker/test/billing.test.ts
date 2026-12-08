import { describe, expect, it } from 'vitest'
import {
  BILLING_BETA, BILLING_REFRESH_MS, BILLING_RETRY_MS, BILLING_VERSION, NO_BILLING, billingCounters, billingDue, billingKey,
  billingRequest, parseBilling, refreshBilling, type BillingDoc,
} from '../src/billing.ts'

const NOW = Date.parse('2026-12-08T06:30:00Z')
const KEY = 'sk-ant-synthetic-' + 'a'.repeat(40)
const HOUR = 3_600_000

function answer(body: unknown, status = 200): typeof fetch {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
}

describe('Anthropic bill', () => {
  it('runs only with a well-formed key', () => {
    expect(billingKey({})).toBeNull()
    expect(billingKey({ ANTHROPIC_ADMIN_KEY: '' })).toBeNull()
    expect(billingKey({ ANTHROPIC_ADMIN_KEY: 'not a key' })).toBeNull()
    expect(billingKey({ ANTHROPIC_ADMIN_KEY: ` ${KEY}\n` })).toBe(KEY)
  })

  it('asks for the UTC month to date with the beta and version headers', () => {
    const request = billingRequest(KEY, NOW)
    const url = new URL(request.url)
    expect(url.pathname).toBe('/v1/organizations/analytics/cost')
    expect(url.searchParams.get('starting_at')).toBe('2026-12-01T00:00:00.000Z')
    expect([...url.searchParams.keys()]).toEqual(['starting_at'])
    expect(url.searchParams.has('group_by[]')).toBe(false)
    expect(request.headers.get('x-api-key')).toBe(KEY)
    expect(request.headers.get('anthropic-version')).toBe(BILLING_VERSION)
    expect(request.headers.get('anthropic-beta')).toBe(BILLING_BETA)
  })

  it('reads the total in cents and the freshness, and refuses another shape', () => {
    expect(parseBilling({ data: [{ cost: { amount: '901.250000', currency: 'USD' } }], data_refreshed_at: '2026-12-08T02:00:00Z' }))
      .toEqual({ cents: 901.25, refreshedMs: Date.parse('2026-12-08T02:00:00Z') })
    expect(parseBilling({ data: [], data_refreshed_at: null })).toEqual({ cents: 0, refreshedMs: null })
    expect(parseBilling({ data: [{ cost: { amount: '-1', currency: 'USD' } }] })).toBeNull()
    expect(parseBilling({ data: [{ cost: { amount: '1', currency: 'EUR' } }] })).toBeNull()
    expect(parseBilling({ data: 'x' })).toBeNull()
    expect(parseBilling(null)).toBeNull()
  })

  it('keeps a success for six hours and waits an hour after a failure', () => {
    expect(billingDue(NO_BILLING, NOW)).toBe(true)
    const fresh: BillingDoc = { last: { month: '2026-12', cents: 1, refreshedMs: null, checkedMs: NOW - HOUR }, failure: null }
    expect(billingDue(fresh, NOW)).toBe(false)
    expect(billingDue(fresh, NOW - HOUR + BILLING_REFRESH_MS)).toBe(true)
    expect(billingDue({ ...fresh, last: { ...fresh.last!, month: '2026-11' } }, NOW)).toBe(true)
    const failed: BillingDoc = { last: null, failure: { atMs: NOW - 10 * 60_000, reason: '403' } }
    expect(billingDue(failed, NOW)).toBe(false)
    expect(billingDue(failed, NOW - 10 * 60_000 + BILLING_RETRY_MS)).toBe(true)
  })

  it('records a success, then a refusal without losing the last bill', async () => {
    const ok = await refreshBilling(NO_BILLING, KEY, NOW,
      answer({ data: [{ cost: { amount: '901.250000', currency: 'USD', list_amount: '1000', requests: 3 } }], data_refreshed_at: '2026-12-08T02:00:00Z' }))
    expect(ok).toEqual({ last: { month: '2026-12', cents: 901.25, refreshedMs: Date.parse('2026-12-08T02:00:00Z'), checkedMs: NOW }, failure: null })
    expect(billingCounters(ok, NOW)).toEqual({ anthropic_billed_month_usd: 9.01, anthropic_billed_age_hours: 4 })

    const refused = await refreshBilling(ok, KEY, NOW + BILLING_REFRESH_MS, answer({ error: { type: 'permission_error' } }, 403))
    expect(refused.last).toEqual(ok.last)
    expect(refused.failure).toEqual({ atMs: NOW + BILLING_REFRESH_MS, reason: '403' })
    expect(billingCounters(refused, NOW + BILLING_REFRESH_MS)).toEqual({ anthropic_billed_month_usd: 9.01, anthropic_billed_age_hours: 10, anthropic_billing_failed: 1, anthropic_billing_status: 403 })
  })

  it('names a network failure and an unreadable body, and reports nothing from last month', async () => {
    const network = await refreshBilling(NO_BILLING, KEY, NOW, () => Promise.reject(new TypeError('network')))
    expect(network.failure?.reason).toBe('network')
    expect(billingCounters(network, NOW)).toEqual({ anthropic_billing_failed: 1 })
    const invalid = await refreshBilling(NO_BILLING, KEY, NOW, () => Promise.resolve(new Response('not json', { status: 200 })))
    expect(invalid.failure?.reason).toBe('invalid')
    const old: BillingDoc = { last: { month: '2026-11', cents: 5000, refreshedMs: null, checkedMs: NOW - 30 * 24 * HOUR }, failure: null }
    expect(billingCounters(old, NOW)).toEqual({})
    expect(billingCounters(NO_BILLING, NOW)).toEqual({})
  })
})

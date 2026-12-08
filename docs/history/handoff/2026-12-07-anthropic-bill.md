# Router reads the Anthropic bill

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: Router's Claude estimate runs about twice the bill for Haiku tool loops, so the month's spend could not be read
  from Router alone (Duet brainstorm item E1).
- `model-router/worker/src/billing.ts`: with the optional Router secret `ANTHROPIC_ADMIN_KEY`, RouterEngine asks the
  Usage and Cost Analytics API (`/v1/organizations/analytics/cost`, beta header) for the UTC month to date, keeps only
  the total in cents and the API's freshness, reuses a success for 6 hours and waits an hour after a failure. Ops
  status triggers it after answering (`waitUntil`) and reports `anthropic_billed_month_usd`,
  `anthropic_billed_age_hours`, `anthropic_estimated_month_usd` and `anthropic_billing_failed`; Home labels them.
- Release: the optional GitHub production secret `MODEL_ROUTER_ANTHROPIC_ADMIN_KEY` becomes `ANTHROPIC_ADMIN_KEY`
  (tools/deploy-vars.mjs, release-model-router action, worker-release.yml, app.toml, secret manifest, drift-desired).
  Root and Router AGENTS name it as the one key that comes through GitHub.

## Evidence

- `model-router/worker/test/billing.test.ts` (request shape, parsing, refresh timing, failure keeps the last bill,
  counters), `runtime.test.ts` (no counters without the key; with it Ops reports the synthetic bill after one cost
  request), `tools/test/deploy-vars.test.mjs` (optional key checked and trimmed). Router vitest (10 files, 222 tests
  with runtime), tsc, eslint, deploy-vars node tests, generate.py --check and drift_desired --check pass locally.

## Remaining

- handoff/anthropic-bill-acceptance.md.

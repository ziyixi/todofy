# Router names the Anthropic bill's HTTP status

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- Why: after the first release (#311) Home showed `anthropic_billing_failed` = 1, and the failure reason stays in
  RouterEngine's storage, so nobody could tell a key without Admin API access (401/403, which the docs describe for an
  individual Console organization) from a request the API rejects (400).
- `billingCounters` also reports `anthropic_billing_status` (the HTTP status) while the latest attempt failed with one;
  network, timeout and unreadable answers keep only `anthropic_billing_failed`. Home labels it.
- The request no longer sends `limit`: with no grouping and no time buckets the API answers one row, and an
  out-of-range page size would be a 400 of our own making.
- Router design "Anthropic bill" and the ops-v1 implementation reference name the new counter.

## Evidence

- Router vitest 10 files / 222 tests, tsc and eslint pass; Home labels test passes.

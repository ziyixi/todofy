# Anthropic monthly limit after deploy

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: model-router, dashboard
Check: owner: confirm zero Home drift and budget.json limit display after Router release

## Remaining

1. After the Router release, Home's drift check shows no difference (the monthly limits now live in
   `model-router/worker/src/budget.json`, not in Worker variables) and the D1 indexes `requests_claude_started` and
   `requests_gemini_started` exist (migrations 0006 and 0008 applied).
2. The next Newsletter run and Mailsort/Todofy calls succeed (each caller's month estimate is below its budget.json
   cap; the Anthropic stop is 95).

Archive this file once 1 and 2 are observed.

## Disposition

The outstanding checks moved to `handoff/model-router-live-checks.md`. Consolidation does not establish live acceptance.

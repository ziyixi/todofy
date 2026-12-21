# Model Router caller model lists: checks after release

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: model-router
Check: owner: confirm per-caller model allowlists in Model Router status after release

## Remaining

1. After the Model Router release: Home's Model Router row shows `openai_estimated_month_usd` and
   `gemini_estimated_month_usd`, below their `budget.json` stops ($10 and $5), and none of the new spend signals
   while every caller is under its cap; Todofy's and Mailsort's settings pages still show their saved models and
   efforts as available.
2. The next daily Newsletter run completes with its usual models.
3. After the Codex gateway release: its `/healthz` reports `login_state`, `ok` once a call has run.

Archive this file once all three have been observed.

## Disposition

The outstanding checks moved to `handoff/model-router-live-checks.md`. Consolidation does not establish live acceptance.

# Rebuild the Model Router's overview as one combined chart

Branch: claude/project-thread-wlgov8
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: model-router

The owner approved the redesign of the owner UIs on 2026-12-22. This is the page about models.

## Done

- The page: facts, the five steps of a call, the month's spend by caller or by model against each limit, the spend of
  each UTC day, and each caller's speed and failures. Every mark opens one detail window, named in the address
  (`#/overview/<kind>/<id>`). It replaces the metric cards, the hand-written trend charts, the budget bars, the model
  table and catalogue, and the overview's filters.
- `GetUsage` groups by caller as well, counts the calls behind hourly rollups and private batches, and answers the
  month's total limit and each caller's last seven days. `GetUsageDetail` answers one opened chart.
- No migration and no new secret. An hourly rollup written before this release has no `call_count`; the page then says
  「至少」 until those rows leave the month.
- 试运行 keeps what was typed and the last answer while another tab is open.

## Evidence

`bazel test //model-router/... //proto:check`; the page and five opened details in Chromium at 1440 and 390 px, on
synthetic answers.

## After the release

The daily numbers match the request records, and the month's spend matches the budget reads for a caller without a
`counted_from`.

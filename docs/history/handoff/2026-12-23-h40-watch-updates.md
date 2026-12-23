# Keep Watch alerts tied to the selected block

Branch: codex/h40-watch-updates
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: watch

## Changes

- A browser that finds the selected block in a new place compares a typed condition with the last notified
  snapshot. A lost block drops the suspect previous value. A verified drop and rise still triggers the alert.
- The picker and Worker use the same date parser. A year and month cannot offer a day trigger. Ordinary words
  beginning with a month's abbreviation do not count.
- A completely moving picture counts as SELF_CHANGING. The zero placeholder carries no information about a replacement.
  A judged text made up of ignored lines keeps the notified view and can still report new text.
- See [picked blocks](../../../watch/docs/design.md#a-picked-block) and the
  [row measurements](../../../watch/docs/design.md#8-http-surface-limits-and-cost).

## Verification

Before the fix, eight focused cases failed in workerd. They included a spurious rise from 50 to 100 and an
earlier date on a redesigned page. The parser treated Decor as December. Chromium offered dates for a month
alone and confirmed that a completely moving picture returned a zero difference.
After the fix, all 26 targets of `bazel test //watch:check --nocache_test_results --jobs=2 --local_test_jobs=1`
passed. They included 195 workerd cases, the separate CPU budget, 265 Worker unit cases, 46 browser cases for
the page program, 114 Web unit cases and UI checks at 390 and 1440 pixels. The notification assertions separate
the delivery outbox from the independent evidence feed.

## Integration

Run the branch checks before merging. After the ordinary release, verify the corresponding main revision and
reconciliation. All local data, sites and notifications were synthetic. No production checks ran here.

# Show stopped watches and restore the filtered list on return

Branch: codex/h40-watch-navigation
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: watch

## Changes

The [overview](../../../watch/docs/design.md#9-the-ui) counts automatically paused pages with those that cannot be read.
Manual pauses stay separate. The reading step names how many paused after repeated failures, including the case with
no active watch. A stale tab uses the existing five-minute or new-local-day refresh. Add flows, unsaved settings
for whole pages and picked blocks, and open windows keep their contents. The list restores its search from the
address and returns to the saved scroll position once the filtered results arrive.

## Verification

On the original revision, the first screen omitted the automatic pauses, the search was absent on return,
and four stale views did not reread on the next local day. An additional boundary case showed 0 / 0 normal.
The existing shared components already closed a detail with Back and kept Undo in the dialog. Regression tests
exercise both through Watch, supplying the popover API missing in jsdom. No shared component needed changing.

All six uncached targets passed with two build jobs and one local test job. The Web checks covered 129 cases,
lint, type checking and Chromium page checks at 390 and 1440 pixels. The shared UI DOM and chart detail suites
passed 14 and 15 cases. Back, Undo, delayed results, clock changes and draft protection were exercised in the
synthetic DOM. The browser checks covered the built pages, accessibility, errors and overflow.

## Integration

Run the branch checks before merging. After the ordinary release, verify the corresponding main revision and
reconciliation. All local data, sites and notifications were synthetic. No production checks ran here.

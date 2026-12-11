# Let review packs carry the formal links that contradict one another

Branch: claude/graph-review-conflicts-1796988949
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `graph.review.v1`: a review reason `in_conflict` and an optional `ReviewItem.conflict` (`ReviewConflict`: its kind,
  cycle, clash or mirror_clash, and up to 8 `ConflictLink`s by name, predicate and polarity). A private batch
  application will offer each link of a set of formal links that cannot all be true (proved so by its rules check)
  as a suspect item with the whole set, so the daily reviewing session judges each link closed book and learns
  whether the data or a rule is wrong.
- Personal MCP passes both through `graph_review_pack` unchanged (new test).

## Remaining

- The private application's engine and gateway start sending `in_conflict` items only after this deploys (a
  reason or field the deployed contract does not know would make the connector refuse the page).

## Merge order

Before the private application's change that sends the items.

## Evidence

- `//proto/...` Bazel tests pass (lint included); `tsc`, the review tools' vitest file, eslint and prettier pass.

## After release

- Personal MCP deploys with the new contract.

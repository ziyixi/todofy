# Insights and shown sentences in the review packs

Branch: claude/project-thread-gdvglw
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `graph.review.v1` gains two strata (`STRATUM_NEW_LINK`, `STRATUM_INSIGHT`) with their reasons, two problems
  (`PROBLEM_WORDING`, only with supported; `PROBLEM_TRIVIAL`, for an insight), the sentence the owner reads for an item
  (`shown_text`), an insight's passages (`evidence`, 8 at most) and the measurement of insights by kind. Fields are only
  added, so a pack without them reads as before.
- The Personal MCP review tools take the two problems, check which verdict each goes with, and describe the new items. The
  relation tools say that `sells_offering` means offering a product, never selling it off. Both copies of the skill say
  the same.

## Order

This half goes first, on its own. A private batch application then starts to send the new fields; its pull request and the
pin that carries it follow. A gateway that sends nothing new keeps working with this half.

## Evidence

The proto checks and all of `//personal-mcp/worker` (unit, runtime, lint, types) pass locally under Bazel, with new tests
for the two kinds of item and for each refused pair of verdict and problem.
After the merge, check that Personal MCP is released from the commit that carries this and that
`graph_review_packs` answers.

# Pin a private application's extraction accuracy work and widen its review measurement

Branch: claude/project-thread-6uq1xw
Status: in-progress
Updated: 2026-12-13

## Done

- The private gitlink moves to the private change that gives each extracted relation its own status, adds four
  checks, cleans summaries, narrows a conflict rule and widens its review measurement (details in the private
  repository's handoff file).
- `graph.review.v1` `ReviewMeasurement` gains five OPTIONAL fields (7–11: `by_reader`, `by_day`,
  `in_graph_problems`, `held_judged`, `in_graph`). Personal MCP passes them through (its read is lenient, so either
  deploy order works) and its `graph_review_pack` description names them.

## Remaining

- Merge the private PR, move the gitlink to its merge commit, merge this PR, then the private release.

## Merge order

After the private PR.

## Evidence

- Pending branch CI.

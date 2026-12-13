# Pin a private application's extraction accuracy work and widen its review measurement

Branch: claude/project-thread-6uq1xw
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- The private gitlink moves to the private squash merge commit of the change that gives each extracted relation its own status, adds four
  checks, cleans summaries, narrows a conflict rule and widens its review measurement (details in the private
  repository's handoff file).
- `graph.review.v1` `ReviewMeasurement` gains five OPTIONAL fields (7–11: `by_reader`, `by_day`,
  `in_graph_problems`, `held_judged`, `in_graph`). Personal MCP passes them through (its read is lenient, so either
  deploy order works) and its `graph_review_pack` description names them.

## Remaining

- None in this repository; the private release follows the merge.

## Merge order

After the private PR.

## Evidence

- The first pin run (gitlink at the private branch head): private plan and all three private test shards green,
  public Bazel shards green; only the two checks that need the private commit on the private main failed.

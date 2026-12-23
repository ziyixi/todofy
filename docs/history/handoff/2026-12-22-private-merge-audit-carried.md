# The weekly check of private merges accepts a merge inside a checked head

Branch: claude/project-thread-5y0r81
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `tools/bazel/ci/private_merge_audit.py` flagged every pull request that a carrier branch brought along, because only
  the carrier's head had a run. A head without a green run of its own now also passes when an approved head contains it
  and that head's run was created, and green, before this merge. The line then ends with `covered_by=<approved head>`.
- Whether one head contains the other comes from GitHub's comparison, so no private clone is needed. When GitHub cannot
  answer, the audit ends with exit 2 and clears nothing.
- `docs/ci-health.md` step 2 and `tools/bazel/ci/README.md` say so.

## Evidence

- `//tools/bazel/ci:private_merge_audit_test` passes.
- On recorded answers for the 94 merges since 2026-12-21, 21 of the 25 flagged ones are covered by the pull request
  merged one or two seconds before them; the other four stay flagged. That took 25 comparisons. The new script has not
  run against GitHub itself: the hourly limit was used up.

## Checks after the merge

- The next weekly upkeep's `PRIVATE_MERGE_AUDIT_SUMMARY` lists as flagged only merges that no checked head contained.

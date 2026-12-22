# Initialize release limitations for every statement mode

Branch: fix/panels-limitations-init
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Initialize the two limitation lists before choosing a statement mode. Cover empty and populated release output without changing derived statements.

## Evidence

The new six-case regression failed with an unbound manifest_lims on legacy and none when a release extractor returned columns. Initialize the two containers together, keeping the set and list types of the derived path. All three modes now preserve existing columns and add the release limitation exactly once for populated results. Both synthetic derived frames (9 by 343 and 9 by 364) have identical Arrow IPC data and index bytes before and after the change. All 34 uncached Bazel targets passed, including SDK, typing and documentation checks. Check main and reconciliation after merge.

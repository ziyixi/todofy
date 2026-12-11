# Pin a private batch application's whole-graph sweep corrections

Branch: claude/project-thread-8hzyy1
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit whose twice-daily job takes reviewed correction files (two
  things that are one, a wrong merge undone, a link its quote does not state, a link moved to the right thing or
  given its validity time, its two ends swapped, a qualifier its quote does not state dropped) into its append-only
  logs before each rebuild, shipped as their own ConfigMap.
- The gitlink points at the private squash commit, which also carries the private main commits merged before it.

## Remaining

- None for this pin; the sweep's correction files come in their own pins.

## Merge order

After the private PR.

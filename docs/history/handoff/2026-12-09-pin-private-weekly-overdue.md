# Pin the private weekly probe fix for early cycles

Branch: claude/project-thread-e4pe1l
Status: merged
Archived: 2026-12-09

## Done

- Home raised a weekly `weekly_overdue` warning on 2026-12-09 for the private application although its weekly cycle
  had delivered. Before a week's due time the private weekly probe judges the previous week, and it counted that week
  delivered only when the latest cycle belonged to it; a cycle run early in the next week therefore turned an already
  delivered week overdue until the next due time.
- Pinned the `private` gitlink to the private commit that also counts the due week delivered when a later cycle
  delivered or one of the week's own attempts did. Details stay in the private repository's archived handoff.

## Verification

- The private shards of this PR's `CI and deploy` run build and test the pinned private sources.
- After the release, the weekly probe answers `ok` and Home drops the warning at its next tick.

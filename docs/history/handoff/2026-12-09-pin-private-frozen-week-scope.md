# Pin the private frozen-week scope rule

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-09

## Done

- Pinned the `private` gitlink to the private commit (`d59a990`) that judges a frozen weekly cycle by what can still
  change its archive instead of requiring every later daily plan to equal its admission. Rows a later report adds
  become the next freeze's masks. A cycle whose batch has started is paused only by a plan that blocks or a report
  the gate cannot read, so it reaches a terminal phase and the next week can freeze. The same-week replacement freeze
  from the previous pin stays as the fallback for a missing clock proof. Details stay in the private repository's
  archived handoff.

## Verification

- The private shards of this PR's `CI and deploy` run build and test the pinned private sources.
- After release, the private weekly health probe should keep reading `ok` for the completed week.

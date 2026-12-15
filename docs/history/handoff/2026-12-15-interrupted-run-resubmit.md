# A private app's interrupted notebook runs run again once

Branch: claude/project-thread-2yjrfu
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The private submodule pin moves to the commit where a private app submits a console notebook run again, once,
  after a restart of its own service stopped it, and where its weekly data gate counts a reference run's failed units
  so an interrupted run that accounted for every unit reads as an observation. Tests and evidence are in the private
  repository's own handoff.

## Merge order

The private PR merges first (merge commit); the pinned commit is then on the private main.

# Remove a finished private migration and the free-plan design rule

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

- The private application's one-off storage migration finished in November, and the owner approved deleting its code
  (2026-12-21). This is the public half: Private operations and Private release no longer list the `private-migration-*`
  operations or upload their encrypted report, and Private Bazel no longer runs the pinned rollback drill, so its jobs
  need no `packages: read`.
- The owner dropped the rule that every app is designed for Workers Free (2026-12-21): new work follows the paid plan's
  limits, still without new paid products. AGENTS.md states it; app AGENTS files point there. No limit in code changed.

## Merge order

This change first. The private half deletes the code those operations and the drill ran, and then its pin follows in
another pull request; until it lands the private entry point only keeps operations nobody can dispatch.

## Evidence

The workflow tests ran locally with the same result as the merge base, apart from the removed cases.

## After release

Nothing to check on production: no release input changed.

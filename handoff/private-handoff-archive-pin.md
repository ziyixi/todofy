# Pin a private batch application's archived handoff

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch commit that archives a finished private handoff with its outcome (a
  second reading of every document) and moves two private pointers to the archive. Documentation only; no parent
  code changes.

## Remaining

- Merge the private PR, then point `private` at its merge commit on the private main.

## Merge order

The private PR first, then this one.

## Evidence

- Private handoff check: 0 errors, 0 warnings; private privacy scan: 0 findings.

## After release

- None.

# A private model fit no longer depends on decomposition signs

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The private submodule pin moves to the commit whose factor fit keeps each factor's sign consistent through its
  QR step, so the fitted weights are the same whatever signs the linear algebra library picks. Its tests and
  evidence are in the private repository's own handoff.

## Merge order

The private PR merges first; the pin moves to its merge commit before this branch merges.

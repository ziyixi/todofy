# Release check isolation pin

Branch: claude/project-thread-43ybt7
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

Advance the private component pin. When one private application's release check fails, the other changed private
applications are still released, and the run then fails with that check's error.

## Merge order

The private change first, at the head this branch's CI checked; then this pin at the commit it merged as.

## Evidence

The private unit tests, Ruff, mypy and the handoff checks passed locally. This branch's CI covers the pin.

## After release

Check that the private lane settles and the reconcile of the same commit passes.

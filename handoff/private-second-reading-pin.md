# Pin a private batch application's partial second reading

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch commit that lets a private batch application replace an earlier reading
  of a document even when one part of the new reading could not be produced: only what the earlier reading took
  from that part stays, instead of the whole document's earlier reading. The parent's code is unchanged: no new
  release step or job code leaves the private boundary.

## Remaining

- Merge the private PR, then point `private` at its merge commit on the private main.

## Merge order

The private PR first, then this one.

## Evidence

- Private plain runs: engine tests and lint pass (details in the private handoff).

## After release

- None in the parent; the private application's next runs show it.

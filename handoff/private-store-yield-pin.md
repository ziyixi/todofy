# Pin a private batch application's scheduled runs giving way to a long run

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch commit that lets a private batch application's scheduled runs give their
  turn to a long run a release started, instead of failing while it holds the application's store, and lets that
  long run wait out a whole scheduled run. Releases then need no quiet window. The parent's code is unchanged: no new
  release step or job code leaves the private boundary.

## Remaining

- Merge the private PR, point `private` at its merge commit on the private main, and merge this one after a full
  `CI gate`.

## Merge order

The private PR first, then this one.

## Evidence

- Private plain runs: engine and deploy tests pass (details in the private handoff).

## After release

- None in the parent; the private application's next runs show it.

# Pin the private application's encyclopedia seed

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch commit that seeds a private batch application with general encyclopedia
  articles (technologies, organizations, places, events, people in public roles), beyond companies (owner decision
  2026-12-11). The parent's code is unchanged: no new release step or job code leaves the private boundary.

## Remaining

- Merge the private PR, re-pin its merge commit on the private main, archive this file, merge.

## Merge order

The private PR first, then this one.

## Evidence

- Private plain runs: engine and gateway tests pass (details in the private handoff).

## After release

- None in the parent; reading the private application's next run is a private follow-up.

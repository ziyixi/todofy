# Pin a private application's derivation rule for links that carry their own end date

Branch: claude/project-thread-06irc5
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- The private gitlink moves to the private squash merge commit of the change that gives the private application's derivation
  contract a new version: a link that says when it ended, before the year the projection speaks for, no longer counts
  as currently true; its review runbook stops dispatching releases by hand (details in the private repository's
  handoff file).

## Remaining

- None in this repository; the private release follows the merge through the Private lane.

## Merge order

After the private PR.

## Evidence

- The first pin run (gitlink at the private branch head): private plan and all three private test shards green;
  only the two checks that need the private commit on the private main failed.

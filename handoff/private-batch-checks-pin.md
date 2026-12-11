# Pin a private batch application's first link checks

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch commit that adds the private application's first mechanical checks,
  written from its reviewed cases: a link whose end names a kind of organization rather than one, a category of
  laws named as a regulator, and a company named as the regulator of a law, product or resource. A failing link
  is held out of the derived graph; the logs keep it. No parent code changes.

## Remaining

- Merge the private PR, point `private` at its merge commit on the private main, then merge this one.
- Before merging, move this file to the archive with `Status: merged`.

## Merge order

The private PR first, then this one.

## Evidence

- Private replay of the reviewed cases: 0 findings, no case judged supported is held. Private engine tests pass.

## After release

- The private application's release rebuilds its graph without the held links; its next daily report counts them.

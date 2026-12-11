# Pin a private batch application's first link checks

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `private` points at the private branch commit that adds the private application's first mechanical checks,
  written from its reviewed cases: a link whose end names a kind of organization rather than one, a category of
  laws named as a regulator, an organization named as the regulator of a law, product or resource, and a customer
  or subsidiary link that the quote's own wording points the other way. A failing link is held out of the derived
  graph; the logs keep it. No parent code changes.
- The private PR merged; `private` points at its merge commit on the private main, which also carries the private
  commit another branch merged since the last pin.

## Remaining

- None before merge.

## Merge order

The private PR first, then this one.

## Evidence

- Private replay of the reviewed cases: 0 findings, no case judged supported is held. Private engine tests pass.
- First parent CI round on the branch commit: all three private test shards passed; only the pin-on-main
  requirement failed, as expected before the private merge.

## After release

- The private application's release rebuilds its graph without the held links; its next daily report counts them.

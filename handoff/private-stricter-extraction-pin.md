# Pin a private batch application's stricter extraction and full re-read

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

## Done

- `private` points at the private branch commit that applies a whole-graph review's findings to a private batch
  application's extraction: stricter rules for each relation's direction and use, quotes that keep a list's lead-in,
  no generic or listed things, qualifiers only when the quote states them, cleaner names, and a tie-break that a
  shared ticker or abbreviation alone never decides. A new reading of a document replaces the earlier one once all of
  it has been read again. The parent's code is unchanged: no new release step or job code leaves the private boundary.

## Remaining

- Merge the private PR, point `private` at its merge commit on the private main, and merge this one after a full
  `CI gate`.

## Merge order

The private PR first, then this one.

## Evidence

- Private plain runs: engine and deploy tests pass (details in the private handoff).

## After release

- None in the parent; reading the private application's re-read is a private follow-up.

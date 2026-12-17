# Pin a private application's review sample of its satire screen

Branch: claude/project-thread-wdyct2
Status: in-progress
Updated: 2026-12-17

## Done

- Points the private gitlink at the private branch whose daily review samples a few links that a private batch
  application's satire and fiction screen took out, measures how often the screen was wrong, and brings a document's
  links back when the review finds it factual; it also adds a local check of the private mypy ledger before a push.
  The private application's own handoff file has the details.

## Remaining

- Merge the private PR first, re-pin this PR to its merge commit, then merge this PR.

## Merge order

The private PR merges first, after this PR's checks other than the pin task pass; then this PR, re-pinned.

## Evidence

- The private engine suite, lint and type ledger pass locally; CI pending.

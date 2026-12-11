# Pin a private application that keeps learned rules as data and applies them as inferred links

Branch: claude/learned-rules-pin-1797013370
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit where the private application keeps the regularities it learns
  from its own data as rows (measured twice a day, adopted and retired by their measured rate, every change logged),
  and its rebuild applies the rules in force as inferred links, which never count as stated evidence.
- It also carries the private commit where machine proof results that find the store held by another run wait
  beside the store for the next page run instead of being dropped.
- The pin also carries the earlier private commit that ships a second correction file (the same commit another
  open pin PR carries).
- The private commits are on the private main (squash merges) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private application's whole engine suite and its build targets pass locally.

## After release

- The private application's next scheduled collection run measures the rules; its next page run applies any adopted.

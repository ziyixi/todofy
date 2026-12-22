# The reading app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: books, books-convert, platform, storage, dashboard
Check: owner: none; an agent reads a book on two devices and finds a mark of the one on the other

## Remaining

1. Read a book on a phone and a computer, and find a mark of the one on the other. Three real books are on the shelf:
   a paper, an English scan with formulas and a vertical Chinese scan; what they cost and how well they were read stands
   in the [design](../books/docs/design.md#scanned-books).

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- A new Pod of the converter takes a waiting book at once. Its first one hung for 13 minutes with a book in hand
  (December 22): a call to the shelf now ends after 150 seconds in all, and a loop that is silent for four minutes says
  where it hangs as a step `hangs.…` on Home's request traces.

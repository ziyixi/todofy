# The reading app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: books, books-convert, platform, storage, dashboard
Check: owner: none; an agent adds a real book and reads it on two devices

## Remaining

1. Add a real book on the live page, read it on a phone and a computer, and find a mark of the one on the other. The
   buckets, the logins and the namespace are recorded, and the converter is in Flux.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- Scanned books: add one real scan, compare a dozen of its pages with the pictures, and note on the settings page what a
  page cost. The estimate is 0.1 cent; more than 0.3 cent, or a wrong word in every few lines, means another model or
  prompt ([design](../books/docs/design.md#scanned-books)).

# What a review and a walk found in Books

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- **The converter no longer holds the server's report key.** An init container (`[deployment.prepare]` in
  `books-convert/app.toml`) derives the tokens for the shelf and for the traces and writes them where the converter reads
  them. The program that opens files from strangers holds nothing else. Its declared limits are the ones it uses, held by
  a test.
- **The shelf's server.** A reading sent twice counts once (`request_id`, table `requests`, schema 3); a book added again
  after its purge gets addresses no browser has kept; a page's first readings are kept while the better model is away;
  `conversion_stuck` tells a wait for nothing from work under way; the bin takes what a device wrote offline.
- **The page.** What waits to be sent lives in one list all windows share (`books/web/src/outbox.ts`) and leaves it only
  when the server took it or refused it for good; a network that gives nothing for three seconds counts as none; a shelf
  read again keeps the keyboard's place; taps after a swipe, chapters that fail to load and marks over letters of two code
  units work.
- **What a walk through the app found.** A slow opening and a broken upload are told, the contents open where the reader
  is, a folder has an address, a title of blanks is refused at its field.

## After release

- The Pod `books-convert` starts with its init container, and its log has no `NO_TOKEN`.
- On the live shelf: open a folder and go back, open a book and its contents, add nothing.

## Left

- Ten findings about the converter's reading of PDFs, the two worst being pages printed sideways, which lose their words,
  and a listing of numbers only, which can fail a book. They are listed in the hand-over entry `reading-app`.

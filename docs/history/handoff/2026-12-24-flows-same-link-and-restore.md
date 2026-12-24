# The same link is the same book, and flows waits for its own backup

Branch: claude/project-thread-oqj00d
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

Found by reading the code against its design:

- A link sent again more than ten minutes later made a second book and a second task: the flow gave each book the ID of
  its own request, so the shelf could not know the address again.
- On a new account flows served and polled while Storage had no Dropbox yet. Its first row would have kept its own
  second copy from coming back.
- A task's title was escaped like a description. Tasks shows titles as plain text, so brackets and `://` came with
  backslashes.
- `run_failed` counted the failures of 400 days, and the contract says seven. A source that never answered was never
  told of. Both signals carried a metric that neither the contract nor Home knows.

## Changes

- `books.CreateBook` goes without a `book_id`; the shelf names the book by its address. A book it already has ends the
  run with 「已经在书架上」, and one whose file could not be fetched is fetched again and counts as new.
- The object refuses, polls and runs by `expecting(now)`, as Memory, Money and Piano do: also while Storage says that
  it cannot look for a copy yet, for at most a week.
- Titles go out plain, on one line and cut to fit; descriptions stay inert.
- `run_failed`: the last seven days. `start_stuck`: more than two hours without an answer, or never one. Both say `count`.
- `README.en.md` and the architecture name Flows and Memory.

## Evidence

`flows/faults` runs the production bundle: one link sent three times (not fetched, fetched, on the shelf) makes one
book and two tasks, and nothing is taken in for days while Storage has no Dropbox. With either change taken out on
purpose its test fails. `flows/worker/test/ops-status.test.ts` holds the two signals.

## Left open

The first real paper: the owner sends a link to the assistant. The two Watch flows have their own file,
[2026-12-24-watch-notice-path-removed.md](2026-12-24-watch-notice-path-removed.md).

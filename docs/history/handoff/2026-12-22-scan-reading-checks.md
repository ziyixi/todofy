# Scanned books after their first real ones

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Measured the reading of scans on the live service: price, time and wrong characters
  ([design](../../../books/docs/design.md#scanned-books)). The model stays gpt-6-luna.
- The prompt says not to write from memory, and the converter takes off a page's end that the next page opens with
  (`scan.py`): on one page the model had gone on with 50 characters of the next.
- The converter's first live Pod hung for 13 minutes with a book in hand until its liveness probe ended it. The cause is
  not proven: 25 cold starts of the same image did not repeat it. The one call without an end was an answer that drips in
  (httpx's limits count each read). A call now ends after 150 seconds in all, the loop beats before each, and a loop that
  is silent for 240 seconds writes the place where it hangs to the log and the traces.

## After release

- A new prompt reads pages anew: convert the vertical book again and look at the page that repeated the next one.
- The rest is in the open follow-up `handoff/reading-app-first-release.md`.

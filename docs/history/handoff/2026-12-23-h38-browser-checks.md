# Wait for browser history and route cleanup

Branch: codex/h38-browser-checks
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes

The Upcoming test records browser history state before opening Add task and waits for that state to return
before reloading. The planning drag tests let registered routes finish before Playwright closes the context.
Both changes are confined to the original browser specs. Their assertions and the application are unchanged.

## Evidence

On the original main code the Upcoming reload failed in two of three full runs. Temporary event logging
showed the dialog issuing Back while the reload was fetching the document. Chromium canceled it with
`ERR_ABORTED`. The passing run completed Back before the reload.

The planning stub reads the refreshed task list after a refused reorder. An earlier test run tried to read
a disposed response. The original full spec also passed three times, so the local drill held that read at
teardown. Closing the context with one route still active reproduced the same error in three of three runs.
Waiting for active routes left zero unfinished reads on close and passed all three runs. No diagnostic
hooks, artificial delays or additional retries remain.

With the temporary hooks removed, the two full browser targets passed all five fresh Bazel runs each
(50 cases in total). All test data and services were synthetic.

## Merge order

Independent of the application recovery changes. This branch changes no production files.

## After release

Use the normal browser checks on the next application change. No production checks or operations are needed.

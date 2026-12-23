# Piano: six findings of a walk through the app

Branch: claude/project-thread-6uhdip
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

A walk through every app on a local cloud with invented data found six things in piano, fixed in one change.

## Done

- The word in the bar counts the scores whose files are not on this device (`shelf/status.ts`, `missing`). Files come
  before pages are read, and also while a piece is open (`sync/sync.ts`, `next` and `hold`).
- A 401 of the service is a login that ran out: the panel offers the login (`api.ts`, `loginOver`).
- A piece or movement that is on the screen as a whole counts like a passage: all its bars, up to 30 minutes
  (`reader/stage.ts`, `still`; `reader/reader.ts`, `settle`).
- The chart gets parts of minutes and rounds only what it writes (`shelf/practice.ts`).
- A visit of less than half a minute is not practice: not on the card, not in the chart, not in the run of days
  (`piece.ts`, `WORTH` and `practiceDays`).
- The sentence about the Apple Pencil stays until a pencil touched a score on this device (`store.ts`, `pencil`).

## Evidence

- `bazel test //piano/web/...`: unit tests with one for each of the six, types, lint and the page in Chromium.
- Not tried on a real iPad.

## After release

- A look at the live shelf and at the panel behind the word in the bar.

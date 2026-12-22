# Six findings of a walk through the piano app

Branch: claude/project-thread-6uhdip
Status: active
Updated: 2026-12-22
Area: piano

A walk through every app on a local cloud with invented data found six things in piano. All six are fixed in one change.

## Done

- The word in the bar counts the scores whose files are not on this device (`shelf/status.ts`, `missing`). Files come
  before pages are read, and also while a piece is open (`sync/sync.ts`, `next` and `hold`).
- A 401 of the service is a login that ran out: the panel offers the login (`api.ts` `loginOver`).
- A piece or movement that is on the screen as a whole counts like a passage: all its bars, up to 30 minutes
  (`reader/stage.ts` `still`, `reader/reader.ts` `settle`).
- The chart gets parts of minutes and rounds only what it writes (`shelf/practice.ts`).
- A visit of less than half a minute is not practice, neither on the card nor in the run of days (`piece.ts` `WORTH`,
  `practiceDays`).
- The sentence about the Apple Pencil stays until a pencil touched a score on this device (`store.ts` `pencil`).

## Remaining

1. The unit tests that say the old behaviour, and one new test for each of the six (`bazel test //piano/web/...`).
2. The sentences in `piano/web/README.md`: the word in the bar, time, the pencil, files while a piece is open.
3. Pull request, merge, and a look at the live page: the shelf, and a one-page piece played for some minutes.

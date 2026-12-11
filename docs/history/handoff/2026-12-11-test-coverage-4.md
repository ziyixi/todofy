# Pin a private application's backup restore fix and its new tests

Branch: claude/project-thread-w41q3w
Status: merged
Archived: 2026-12-11

## Done

- Pins the private repository's main merge of its second test-coverage branch. A private application's backup restore
  now treats a lost or unreadable backup record as unknown instead of as a first disk, and gains tests for its restore
  staging, one rule layer and a worker's queue and control clients. Details live in the private repository's own
  `docs/history/handoff/2026-12-11-test-coverage-2.md`.
- The pin also carries the private main changes already merged before it (it descends from main's previous pin).

## Next

- None in this repository. Remaining private notes are in the private handoff above.

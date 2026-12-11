# A new Mailsort test's row order no longer depends on random IDs

Branch: claude/project-thread-w41q3w
Status: merged
Archived: 2026-12-11

## Done

- `mailsort/worker/test/runtime/labels.test.ts` (added in `2026-12-11-test-coverage-1.md`): the legacy review answer's
  two ledger rows share one clock time, so `ORDER BY create_time, id` ordered them by random ID and failed on main about
  half the time. It orders by label now; six runs in a row pass locally.

## Next

- None.

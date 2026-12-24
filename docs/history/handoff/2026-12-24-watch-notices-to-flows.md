# One moment for both sides: 自动化 tells of watched pages

Branch: claude/project-thread-vk74dy
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## Changes

- `page_changed` and `page_broken` start at 2026-12-24T07:00:00Z (`start.from`) and are no longer on trial. Watch records a
  change confirmed, or a failure that began, at or after the same moment (`TOLD_BY_FLOWS_FROM`) without a task of its own.
  The change stays in the change list, the failure in the assistant's feed.
- Found by a review of the trial version, and fixed here:
  - a watch paused for its failures stays paused when the owner's own check succeeds, so the flow also asks for three failed
    checks in a row;
  - after a restore only changes are held back; a failure from just before it may not have been told, so it is told again
    rather than never;
  - a poll reads up to ten pages of unread changes instead of the first;
  - nothing older than the runs that are kept (400 days) starts one;
  - the steps of both flows try for a day instead of six hours;
  - Watch pauses a watch after two weeks of failures only once it failed three times: with fewer, neither side told of it;
  - Watch's fault tests for its own notices step back to before the moment, or they would fail on any later day.

## Evidence

- On trial with the real apps on 2026-12-24, before this merged: a changed page and a page taken away each made one run
  within five minutes. The first asked the model, which found the change worth a look; both ended at the task step, where
  nothing was made.
- `watch/worker/test/runtime/notify.test.ts`: changes and failures on both sides of the moment; one digest with the earlier
  ones, no task for the later ones, and every event kept.
- `flows/worker/test/engine.test.ts` and `flows/faults`: one task for a change and for a failure from the moment on, none
  for earlier ones, and none while a flow is on trial.

## Left open

Watch's old path: [2026-12-24-watch-notice-path-removed.md](2026-12-24-watch-notice-path-removed.md).

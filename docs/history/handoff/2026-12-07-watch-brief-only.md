# New watches report to the brief, not to Tasks

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: the owner wants Tasks' Inbox to hold real tasks only; Watch changes are read in Duet's morning brief instead
  (Duet brainstorm item B4, recommended default).
- `watch/web/src/settings.ts`: the form has "紧急提醒" (URGENT, a task at once) and, when not urgent, "每日摘要进 Tasks"
  (DIGEST). A new watch saves NONE: its confirmed changes stay in the change inbox and the private feed. A stored
  watch keeps its policy (UNSPECIFIED reads as DIGEST, as the API does). The Dots-only hint is gone; NONE now means
  "brief only" for every watch.
- `personal-mcp/worker/src/day-brief.ts`: `home.watch_changes_new`, Watch's unreviewed changes from its Home tile
  (`changes_new`), and the morning instructions name it in the closing line when it is not 0.
- Docs: `watch/docs/design.md` (`notify_policy`), `personal-mcp/docs/connection.md` ("Day brief").

## Evidence

- `watch/web/src/owner-flows.test.ts`: a new draft saves NONE, digest and urgent choices save DIGEST and URGENT,
  stored DIGEST/UNSPECIFIED/URGENT watches keep theirs. Watch web vitest (37) and eslint pass locally.
- `personal-mcp/worker/test/day-brief.test.ts`: the count comes from the Watch tile. Local vitest, tsc, eslint pass.

## Remaining

- None.

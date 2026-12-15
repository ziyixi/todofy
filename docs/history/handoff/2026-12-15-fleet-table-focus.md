# Fleet's scrolling tables take keyboard focus

Branch: claude/project-thread-hzxy75
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done on this branch

- The new-account drill failed on main from 05:30 UTC on 12-15 in its browser group: `//fleet/web:ui_check` found
  `axe scrollable-region-focusable (.table-scroll)` on the overview at 390 and 390 dark. Both of Fleet's scrolling tables
  (the workload inventory and each chart's data table) are now labelled `role="region"` boxes with `tabIndex={0}`, the
  pattern the shared ESLint preset allows and the other apps use, so a keyboard can scroll them whatever the rows' width.

## After merge

The next New account drill run on main must pass its browser groups, and Home's `actions_account_drill_failed` must
recover.

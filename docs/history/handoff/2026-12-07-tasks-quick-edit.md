# Tasks: inline quick edit from the row menu

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-07

## Done

- The row menu's Edit (right click or More) swaps the row for `TaskQuickEdit`: name, description, date, deadline,
  priority, labels and project, with Details for the full editor. Clicking a row still opens task details.
- The editor reads the task once (`GetTask`) for the full description and a fresh etag; until then the description
  is disabled at its final height and Save is off. Fields changed before the read arrives are kept.
- Save goes through `useTaskActions.saveTask` (the details editor's single etag-checked update). A child edited in an
  expanded branch updates that branch in place, or leaves it when its parent changed.
- Enter in the name (or Ctrl/Cmd+Enter) saves, Escape cancels, focus returns to the row.
- New CSS only uses existing Tasks variables, so the shared recolour applies.

## Evidence

- Local: `tsc`, eslint, the TaskList unit test and Playwright `task-quick-edit`, `task-menus`, `task-tree`,
  `task-row-drag` pass with synthetic tasks. Branch CI is the acceptance gate.

## After release

- Right click a task in the live app, Edit, change a field and save; the row shows the change without a reload.

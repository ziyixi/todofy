# Tasks: bulk actions over a multi-selection

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-07

## Done

- Header Select button enters selection mode (also the menu's Select task and Ctrl/Cmd-click); a click then
  selects, Shift-click selects a range of visible rows, Select all takes every visible row incl. expanded branches.
- `TaskSelectionBar` (toolbar "Selected tasks"): Complete, Date (the shared date picker, typed dates too),
  Priority, Add label, Move, Delete with a confirmation, and Done; Escape also leaves selection mode.
- `useTaskActions.batch` gained `date`, `priority`, `label` and `delete`. Complete, Move and Delete keep the
  ancestor coverage (one write per selected branch); the others write each selected task once. Priority and label
  keep the selection, the rest drop written tasks from it.
- Narrow screens wrap the view header's tools below the title instead of squeezing it.
- New CSS only uses existing Tasks variables.

## Evidence

- Local: `tsc`, eslint, all web unit tests (new batch tests in `useTaskActions.test.tsx`) and Playwright
  `task-bulk`, `tasks`, `task-tree`, `task-row-drag`, `task-menus`, `task-quick-edit`, `titlebar`,
  `sidebar-resize`, `category-drag` pass with synthetic tasks. Branch CI is the acceptance gate.

## After release

- In the live app: Select, pick a few tasks with Shift-click, set a priority, then Done.

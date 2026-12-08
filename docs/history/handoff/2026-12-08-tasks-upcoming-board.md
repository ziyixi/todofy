# Tasks: Upcoming week board

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-08

## Done

- Owner 2026-12-08: build the comparison's recommendations; the week grid is item 8.
- `UpcomingBoard`: seven day columns from the Upcoming week's start, each with that day's `TaskTreeRow`s (menus,
  quick edit, selection, subtasks) and an Add task that opens the editor on that day (`addTaskOn`).
- `TaskDayColumn` drop target (`{ kind: "day", date }`) → `useTaskActions.dropOnDay`: same day is a no-op, another
  day uses `scheduleTask` (keeps a timed task's clock, offers Undo), a selected row with others selected moves the
  whole selection with the batch date. `RowDrops` turns off row drop zones inside the board.
- `upcoming-layout.ts`: List/Board toggle remembered in localStorage; default board at ≥1200 px, list below.
- Board cards hide the plain date (the column names it), description, project and drag handle; labels wrap.

## Evidence

- Local: web tsc, eslint, all unit tests (new: board day drops, layout default and memory) and Playwright
  `upcoming-board` (new target), `tasks` (Upcoming list test now picks List), `pwa-launch`, `task-row-drag`,
  `category-drag`, `task-tree`, `task-menus` with synthetic tasks; synthetic screenshots at 1440 and 1024 px.
  Branch CI is the acceptance gate.

## After release

- In the live app: open Upcoming on a wide window and drag a task to another day.

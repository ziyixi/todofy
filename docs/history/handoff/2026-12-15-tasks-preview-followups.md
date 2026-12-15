# Tasks: the stand-in lists open tasks as the Worker does; the mini timer window recorded as web-only

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- `tasks/mac/scripts/preview.py` leaves completed tasks out of every ListTasks answer unless the read asks for them
  (`include_completed`), as the Worker's `task-read.ts` does. The Plan's `view=all` read no longer counts the done
  step, so the Mac preview pictures and the web show the same open tasks; child and goal reads that ask for
  completed tasks still get them, and the Completed view is unchanged.
- `tasks/parity/ui.toml`: focus element `mini-timer.window` (`only = "web"`): the web timer bar's picture-in-picture
  toggle; the Mac keeps the running session in its menu bar. Marked in planning-ui `App.tsx`; shell lock recorded.

## Checks run

- `check_ui.py`, `check_features.py`, ruff check and format on preview.py, prettier on App.tsx, the stand-in's list
  answers exercised directly (all: no completed; children with include_completed: s1–s3; without: s2, s3).

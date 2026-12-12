# Tasks Mac: task details as a centred dialog

Branch: claude/project-thread-pidcuk
Status: in-progress
Updated: 2026-12-12

## Done

- The owner does not want task details in a side panel: they open as a centred dialog over the whole window, like
  Todoist and like the web's TaskDialog already does (up to 920 × 840 pt, scrim, click outside or Escape closes).
- Two columns from 700 pt: the task (title, Markdown description, planning, steps, subtasks, dependencies) on the
  left, a tinted 272 pt column of properties (project; date, deadline, start ahead; priority, labels, estimate) on the
  right, each under a small heading. Narrower, one column with property rows.
- The page keeps its full width while a task is open (WindowLayout no longer reserves room for a panel).

## Remaining

- Compile on the Mac, snapshot at 1440×900, 1080×1500 and 800×600, merge, release.

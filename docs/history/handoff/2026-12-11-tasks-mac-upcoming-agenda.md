# Tasks Mac app: Upcoming as a week agenda

Branch: claude/project-thread-pidcuk
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Goal

The owner found both the old and the web-matched Upcoming board unattractive
(too showy, too empty). Three options were drawn on the design canvas; the
owner chose B: a row of seven day cards (first task, count), the chosen day
(today at first) opened below in full rows, and the rest of the week as one
line per task. The board stays as the other layout.

## Done in this branch

- `UpcomingAgenda`, `WeekDayCard`, `LaterRow` in TaskListPage.swift; the
  default Upcoming layout is now this list (the board only when chosen).
- Week span in the subtitle; layout and week controls beside the title.
- Rows under the open day show only a clock time (`RowContext.dayKnown`).
- Preview snapshots also capture `upcoming-board`.

## Checked

- SwiftPM compile on the Mac; synthetic-data snapshots of the list and the
  board layouts.

## Next

- Owner review of the snapshots; the web could follow if the owner likes it.

# Tasks Mac app: Upcoming as a week agenda

Branch: claude/project-thread-pidcuk
Status: in-progress
Updated: 2026-12-11

## Goal

The owner found both the old and the web-matched Upcoming board unattractive
(too showy, too empty). Three options were drawn on the design canvas; this
branch builds option A, an agenda: a week strip, then one section per day with
a large date beside its rows, and a single line for a day with nothing planned.
The board stays as the other layout.

## Done in this branch

- `UpcomingAgenda` / `AgendaDay` in TaskListPage.swift; the default Upcoming
  layout is now the agenda (the board only when chosen).
- Week span in the subtitle; layout and week controls beside the title.
- Rows under a day show only a clock time; the last row leaves the hairline to
  the day.
- Preview snapshots also capture `upcoming-board`.

## Next

- Owner picks an option on the card; adjust if it is not A.

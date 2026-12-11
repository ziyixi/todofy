# Tasks Mac app: match the web's sizes and layouts

Branch: claude/project-thread-pidcuk
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Goal

The owner found the redesigned Mac app still off: the task details panel
needs vertical scrolling, and the Upcoming board feels showy and empty next
to the web. This pass takes the web's numbers (font sizes, spacing, board
columns, review lanes, dialog properties) as the reference.

## Done in this branch

- Theme: web page title (25/700), list width 880, row and meta fonts,
  29×29 page actions, borderless value buttons and property rows.
- Rows: web row padding and hairlines; a compact board variant.
- Upcoming: seven tinted columns that share the width, 13pt cards, date-only
  due dates hidden.
- Plan: four review lanes plus a full-width Committed lane; cards with an
  area-coloured left edge.
- Details: breadcrumb header, property rows (project, date, deadline,
  priority chips, labels, estimate), a folded Planning section, flat
  subtasks and dependencies, a narrower inspector.
- Sidebar: web item sizes; smaller footer items.

- Board cards use the whole column (the row menu floats over the corner) and
  show only the time; sidebar rows are 34pt so a laptop window shows every
  project.

## Checked

- SwiftPM compile and `swift test` on the Mac; synthetic-data snapshots of
  Today, details, Upcoming and Plan against the 1.0.2534 shots.

## Next

- Owner review of the new shots; follow-up nitpicks go in a new branch.

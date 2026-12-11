# Mac Tasks app: redesign

Branch: claude/project-thread-pidcuk
Status: in progress
Updated: 2026-12-11

The owner found the first Mac app cramped against the sidebar, small and "default AppKit". This branch restyles it
after an approved design (main window Today with details beside the list, the Plan board, the menu bar window).

## Done

- Shared look (`Views/Theme.swift`): larger type (rows 14 pt, titles 28 pt), 18 pt priority rings, `pageColumn()`
  centres every page in a column (lists 720 pt, boards 1240 pt), section headings, a darker undo bar.
- Sidebar (`Views/Sidebar.swift`): custom rows on the paper background instead of the default source list; projects
  as colour dots; selection in the accent tint; drops, context menus and folding kept.
- Task rows: roomier rows with a hairline, the open task highlighted.
- Task details open in the window's inspector beside the list (`RootView`), not a sheet.
- List pages put Display (show completed, sort), Select, project edits and Refresh in the window toolbar.
- Plan: lanes share the width (scroll only when the window is too narrow), area filter pills, commitment meters,
  area chips on cards instead of a coloured edge.
- Menu bar window: today's summary, quick add with Today / project / priority, a Focus card, Overdue and Today
  groups, Start focus and Move to tomorrow on hover, Open Tasks and Settings in the header.
- Today (web and Mac, `view.today.overdue`): overdue tasks get their own group while something is overdue.

## Remaining

- Compile on the Mac (SwiftPM) and the macOS runner, merge, release, and compare screenshots with the web.

# Tasks Mac app: page pictures that show the page

Branch: claude/project-thread-9f53q7
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The Tasks Mac app workflow's pictures (`tasks-mac-surfaces-*`) showed the sidebar and any dialog, and nothing of the page
itself. Only the snapshot run and its check change; the app looks and behaves as before.

## Done

- Cause: macOS 26 lays a scroll edge effect over a scroll view that reaches the title bar, as every page's does.
  `NSView.cacheDisplay` then leaves out that scroll view and all that lies under it. The snapshot run hides the effect
  while it draws (`tasks/mac/Sources/TasksApp/App/PreviewSnapshots.swift`). Compared on the runner with the window
  server's own picture of the window: the same, except for the scroll bar.
- The run writes how many colours each page's own area has (`pages.json`), and
  `tasks/parity/check_surfaces.py --reports` fails on a page that shows nothing: a blank one has 1 colour, a page of the
  stand-in about 1,200 or more.

## After release

- Nothing to check: no user of the app runs this code.

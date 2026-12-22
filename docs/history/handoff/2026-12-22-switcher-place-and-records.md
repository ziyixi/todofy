# The switcher's place, and the parts for many records

Branch: claude/project-thread-5maa8v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- **The app switcher stands still.** Measured live at 1600 px, its mark stood at 192.5 px in apps whose page scrolls, at
  200 px in the one whose page does not (the scroll bar's half), and at the far left where an app has a side column. The
  shared bar is now as wide as the window, with one left edge, one height and room for the longest name, so the tabs
  beside it start at one place too. A page that grows while it loads keeps the room for its scroll bar.
- `ui_check` measures the mark in every app at both widths (rule UI). Tasks has the switcher in its side column and says
  so (`"switcher": "own"`); it is unchanged.
- **Many records over time** (`packages/ui-charts`): `RangeBar`, `history`, `Records`, and `Rail` for one of many
  beside its page, shown on the component site (`很多条记录`). The pages of requests, letters, deliveries, events and runs
  move onto them in their own changes.
- Columns far above the rest are cut and written out (`cut`, `figures`); `timeline` takes named groups of lanes,
  `systemMap` narrower stops, `Steps` the one shown now; a phone's page row starts at the current page.
- The new app of the money group has its own mark, not the console's; the console's trace page is called 请求追踪, since the
  model page's requests are 请求 in the same suite; the short links stand on one surface, a row's words clear of its edge.

## Checked

- `ui_check` of all thirteen public web UIs, `//packages/ui-charts:check`, `//packages/ui-shell:check`,
  `//tools/css:check`, `//ui/web:check`.

## After the release

- The mark's place in each app, live, at 1440 and at a phone's width.

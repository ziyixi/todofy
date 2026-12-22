# The console's lists become charts with one line each

Branch: claude/project-thread-5maa8v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

The owner looked at the released pages and liked the ones that open with a chart; the ones that were long flat lists or
tiles for each app were not good enough. Redone, on the shared parts of `packages/ui-charts`:

- **应用**: a compact grouped list beside the page chooses the app, no tiles. All apps together: what happened to each in
  two weeks on one time axis. One app: its two weeks, what it handled, its releases, items and operations.
- **流程**: the map of what goes where, and one process as numbered steps whose detail opens beside the drawing.
- **事项**: everything that was open over the kept time on one axis with a time to choose, then one line for each item.
- **存储 › 备份**: when each app was last backed up, copied and read back, on one axis; the numbers of one app in a window.
- **模型 › 请求** (Model Router): ninety days of calls with a window to drag, filters that count at once, why calls failed,
  and one line for each request; a request opens in the page's window (`#/requests/<id>`, as before).
- `GetUsage` takes `time_zone`: the daily buckets of the requests page are the reader's days, so a column and the list
  under it are the same day. `ListRequests` takes `state=unsuccessful`.

Old addresses keep working.

## Checked

- `//dashboard/web/...`, `//model-router/...`, `//proto:check`, `//tools/css:check`, each page at 1440 and 390 with
  synthetic answers.

## After the release

- Each page live at 1440 and at a phone's width; the requests of a day against its column.

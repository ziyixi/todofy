# The server page on one time axis

Branch: claude/project-thread-dwcl5y
Status: merged
Archived: 2026-12-22

One part of the owner UI redesign approved on 2026-12-22: 服务器 in the 个人控制台 suite, which is Fleet's web.

## Done

- 概览 starts at the facts, then six steps with their states, then the load and who was running on one time axis (24
  hours or 7 days), where the memory goes, and four figures. Every part opens one window, its chart first, and what is
  open is in the address (`web/src/links.ts`). 资源 keeps the long history, by application and for the whole host.
- Under them, the map of what goes on inside (`web/src/map.ts`, the shared `systemMap`): what starts work, the tunnel, the
  scheduled jobs and the releases, the applications, their backups. `#/map` goes straight to it.
- `ListJobRuns` reads the `job_runs` history: one job's, or every job of the latest report (`jobs/-`).
- `releases` keeps when a runtime workload's running release changed; `GetFleetStatus` carries the newest 64.
- The page says since when a history is kept, and draws a gap where nothing was recorded.

## After the release

- `releases` begins with one row for each workload, the release that already ran, so the first change is the first dot
  on the 发布 line.

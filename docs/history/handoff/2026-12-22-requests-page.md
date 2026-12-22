# The page 请求 in Home

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

- **What**: Home's page 请求 (`#/requests`): what every service ran in the last 24 hours or on any day of the last year,
  the slowest, failed and latest requests, and one piece of work from its first step to its last, with where its time
  went. It reads the trace store's `TracesApi` through the binding `TRACES` for each request and keeps nothing.
- **Where**: `proto/dashboard/ui/v1/requests_view.proto`, `dashboard/worker/src/requests.ts`,
  `dashboard/web/src/views/RequestsView.tsx`, `components/RequestCharts.tsx`, `components/RequestDetails.tsx`,
  `lib/requests.ts`. The rules are in [the design, §6.2](../../../dashboard/docs/design.md#62-requests).
- **Order**: in one change with the trace store ([its handoff](2026-12-22-trace-store.md)): Home's release binds the
  Worker `traces`, so Deploy releases that one first.
- **Until services send spans** the page says 「这段时间没有记录。」 and its other panels are empty. That is right, not a
  fault: each service turns tracing on in its own change.
- **Checked**: unit tests of the page and of the Worker's reader on synthetic answers, `ui_check` at 1440 and 390, and
  the window by service, by step, for a service and for one hour, by eye on synthetic data.

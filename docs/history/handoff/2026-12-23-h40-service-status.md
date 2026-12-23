# Service status across summaries and details

Branch: codex/h40-service-status
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The overview samples rolling throughput at the same UTC slot each day, keeping only completed days for the chart.
The trace detail retains failed requests, the gateway check distinguishes readiness from availability,
and a later run cannot undo a successful check in the website job.

Fresh Bazel runs reproduced the missing slot, last day, request failure, spurious outage and running state.
The four application suites passed all behavioral checks including the browser checks. A callback in the storage
test needed braces for lint. Recheck the affected targets and follow the normal release and reconciliation.
No manual actions or real requests are needed.

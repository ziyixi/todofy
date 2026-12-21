# Share cursor validation and owner API response handling

Branch: codex/share-owner-api-handling
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Use worker-kit for two identical operations already used by three Workers. Each app retains its cursor shape, paging defaults, error copy, authentication and transaction boundaries. Keep refusal logs limited to the request ID, status and reason.

## Evidence

Shared source counts fell by 76 lines across the three Workers. No test count or other owner changed. The package tests check parameter binding, invalid cursors, localized 404 and HEAD handling, response identity and the exact log fields. The full uncached Bazel run for worker-kit, all three apps, audit and handoff passed 177 targets. One earlier run saw an upload socket close in the machine route test. The unchanged main branch reproduced the same EPIPE during the 2 MiB early refusal. The machine route and its test stay unchanged. Verify main CI, each affected publication and reconciliation after merge.

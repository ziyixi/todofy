# Share cursor validation and owner API response handling

Branch: codex/share-owner-api-handling
Status: in-progress
Updated: 2026-12-21

## Work

Use worker-kit for two identical operations already used by three Workers. Each app retains its cursor shape, paging defaults, error copy, authentication and transaction boundaries. Keep refusal logs limited to the request ID, status and reason.

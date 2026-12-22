# Home reads the assistant's records

Branch: claude/project-thread-wnvrw3
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `GetSchedulesView` and `GetAgreementsView` in Home's owner API (`proto/dashboard/ui/v1/assistant_view.proto`,
  `dashboard/worker/src/assistant-records.ts`): one call each to Personal MCP's `AssistantRecords` entrypoint, over the
  binding `ASSISTANT_RECORDS`. Nothing is kept in HomeState; `dashboard/docs/design.md` §6.1 has the rules.
- The private pin: the scheduled full ops read reports its end.

## Remaining

- The pages 定时任务 and 约定 and the tile on the first page, after the new page frame is on `main`.

## Merge order

After the registry itself (`2026-12-22-assistant-records-store.md`) is live, because the binding names its entrypoint.

## Evidence

- `//dashboard/worker/test:assistant-records_test`, `:http_test`, `//dashboard/worker:lint`, `:types_typecheck_test`,
  `//proto/tools:api_lint_test`, `.github/scripts/test_wrangler_configs.py`.

## After release

- Home's Cloudflare refresh shows no drift, and `/api/v1/schedulesView` answers the registry.

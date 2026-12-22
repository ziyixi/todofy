# A schedule registry and one store of agreements for the assistant

Branch: claude/project-thread-wnvrw3
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Personal MCP keeps the assistant's scheduled tasks and one run for each time a task was due
  (`personal-mcp/worker/src/schedules.ts`), judged from the clock when it is read: waiting, owed, running, done, failed,
  unfinished or missed. The next task that starts is handed the owed runs and fires them, so a run lost to a spent quota
  is made up when there is quota again. `docs/assistant-records.md` in the app has the rules.
- The owner's agreements with their versions, last days and readers (`agreements.ts`), handed to each run that starts.
- Eight tools on the main connection (`schedule-tools.ts`); the morning's full `day_brief`, the ops round's `ops_checkin`
  and the full `ops_brief` are recorded by the server without a change to their prompts.
- `schedule_finish` is also on the owner's operations connection, the only one the brief's task uses.
- `assistant.records.v1` and the `AssistantRecords` entrypoint for Home. Backup schema 10 (five new tables).
- `croner` 11.2.0 reads the cron expressions.
- Home reads both: `GetSchedulesView` and `GetAgreementsView` in its owner API
  (`dashboard/worker/src/assistant-records.ts`), one call each over the binding `ASSISTANT_RECORDS`; nothing is kept in
  HomeState (`dashboard/docs/design.md` §6.1).
- The daily newsletter's `context` now carries the agreements the owner said it should go by (`newsletterAgreements` in
  `store.ts`); it answered an empty list before.
- Recall's test of a refused oversized upload no longer writes a body the Worker closes the connection on (EPIPE in CI).

## Remaining

- The pages 定时任务 and 约定 and the tile on Home's first page, after the new page frame is on `main`.
- After the release: register the assistant's tasks with `schedule_sync`, and move the agreements in.
- The brief's own instructions, in the private policy, still have to tell its task to call `schedule_finish`.

## Merge order

One release: the Deploy workflow releases Home after Personal MCP, whose entrypoint Home's binding names.

## Evidence

- `//personal-mcp/worker:unit_tests`, `:runtime_tests`, `:lint`, `:typecheck_tests`; new tests `schedules`, `agreements`,
  `schedule-tools`, and one in workerd that records a round on one connection and reads it back as Home does.
- `//dashboard/worker/test:assistant-records_test`, `:http_test`, `//dashboard/worker:lint`, `:types_typecheck_test`;
  `//recall/worker/test:runtime_api_test` twenty times.
- `//proto/tools:api_lint_test`, `:format_test`, `:lint_test`, `//proto:lint`.

## After release

- `tools/list` on the main connection has the eight tools, and `schedule_list` answers an empty registry.
- The next daily backup carries schema 10.
- Home's Cloudflare refresh shows no drift, and `/api/v1/schedulesView` answers the registry.

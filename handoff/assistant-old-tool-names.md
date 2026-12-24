# The old names of the assistant's reading tools

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: personal-mcp
Check: owner: none; an agent deletes the old names once the counts show that nobody calls them

## Remaining

Five tools are old names of others and say so in their description: `cloud_app_status`, `connection_status`,
`work_context`, `work_export` and `schedule_text_get`.

1. Read `cloud_status` with app `personal-mcp`: `connection.tool_calls` has the calls of each tool since `since`, with
   the last day of each.
2. Once an old name has had no call for four weeks, delete it with its tests, its place in the lists of
   `worker/test/runtime`, and in `worker/src/env.ts`, `docs/connection.md`, `packages/edge-auth/SPEC.md` and
   `.codex/README.md`. The automation connection has `cloud_app_status` too.
3. The texts of the assistant's scheduled tasks may still name an old tool: look there before deleting.

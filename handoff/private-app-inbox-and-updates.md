# Private-app Tasks inbox source, Personal MCP action-notice bridge, and private submodule update

Branch: feat/private-app-inbox-and-updates
Status: in-progress
Updated: 2026-12-06

## Completed

- Added the generic `'private-app'` source to `tasks` (`TaskInbox`, `inbox-routes.ts`, migration `0011_task_inbox_private_app.sql`, and runtime tests) and guarded `ops-catalog.test.ts` against Sunday automatic weekly-review creation.
- Added reverse-bound `PrivateActionBridge` (`props = { source = "private-app" }`) and generic `action_notice_get` / `action_notice_confirm` MCP tools to `personal-mcp` (DO backup `SCHEMA_VERSION = 3`) and updated both `claude/skills/personal-cloud/SKILL.md` and `plugin/skills/personal-cloud/SKILL.md`.
- Private submodule updates are tracked in the private repository's own handoff.

## Remaining

- Merge the private PR first, pin its `main` commit here, pass `CI gate`, merge to `main`, and verify `CI and deploy`, `Private lane`, and same-SHA `Personal cloud reconcile`.
- Owner to re-upload the updated `personal-mcp/claude/skills/personal-cloud/SKILL.md` in claude.ai and refresh the Personal Cloud connector tool catalog so Claude and Duet see `action_notice_get` / `action_notice_confirm`.

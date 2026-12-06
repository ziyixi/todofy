# Private-app Tasks inbox source, Personal MCP action-notice bridge, and private submodule update

Branch: feat/private-app-inbox-and-updates
Status: merged
Archived: 2026-12-06

## Done

- Added the generic `'private-app'` source to `tasks` (`TaskInbox`, `inbox-routes.ts`, migration `0011_task_inbox_private_app.sql`, and runtime tests) and guarded `ops-catalog.test.ts` against Sunday automatic weekly-review creation.
- Added reverse-bound `PrivateActionBridge` (`props = { source = "private-app" }`) and generic `action_notice_get` / `action_notice_confirm` MCP tools to `personal-mcp` (DO backup `SCHEMA_VERSION = 3`) and updated both `claude/skills/personal-cloud/SKILL.md` and `plugin/skills/personal-cloud/SKILL.md`.
- Pinned the `private` gitlink to private `main` (`9a11c04e0b0fc3e1f4decde08fe7d8c0f5202ba6`); private implementation and verification details remain in the private repository's archived handoff.

## Follow-up

- Tracked in `handoff/personal-mcp-action-notice-setup.md` for refreshing the Claude/Duet skill & connector tool catalog after release.

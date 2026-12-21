# Mail de-noise acceptance after deploy

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: todofy, personal-mcp
Check: owner: verify mail_list needs_action_only=true returns only actionable mail

## Remaining

1. After Todofy and the Personal MCP deploy, `mail_list` answers `needs_action` and `needs_action_only=true` lists
   only mail that needs action (`core/mailbox.needs_action`); `mail_dismiss` dismisses and keeps summaries readable.
2. After the next daily retention tick, the pending count falls by the no-action mail older than 72 hours (the tick
   log line `mail_dismissed` carries the count; a backlog over 100 takes several ticks), and `needs_action_count`
   equals the remaining pending mail minus the young no-action mail.
3. The owner saves the updated Claude skill (`personal-mcp/claude/skills/personal-cloud/SKILL.md`) in claude.ai so
   Duet knows `mail_dismiss` and `needs_action_only`; the connector's tool list refreshes by itself.
4. Over the next week, new briefs for receipts and promotions end in "无需操作。" more often than before (the prompt
   change); any action-needing mail that was auto-dismissed is a bug: report its event ID only.

Archive this file once 1 to 3 are observed.

## Disposition

The outstanding checks moved to `handoff/mail-mcp-brief-checks.md`. Consolidation does not establish live acceptance.

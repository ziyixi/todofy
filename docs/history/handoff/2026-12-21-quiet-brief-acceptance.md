# Quieter morning brief acceptance after deploy

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: personal-mcp, dashboard
Check: owner: confirm quieter morning brief formatting in live Duet brief

## Remaining

1. After Todofy deploys, `mail_list({needs_action_only: true})` no longer lists mail whose stored summary ends a
   sentence or a line with a no-action phrase (order confirmations, receipts and promotions whose second line closes
   with "无需操作。"), and `needs_action_count` falls with it.
2. After the next daily retention tick, the pending count falls by that mail once it is 72 hours old (the tick log
   line `mail_dismissed` carries the count; a backlog over 100 takes several ticks).
3. After the Personal MCP deploys, `day_brief({})` has no `action_notices.weekly_cycles` while the private app's week
   is neither late nor held for a reason, and Duet's 07:30 brief lists mail without asking about each one.
4. Over the next days, a mail that needed the owner but was counted as needing no action is a bug: report its event
   ID only.

Archive this file once 1 to 3 are observed.

## Disposition

The outstanding checks moved to `handoff/mail-mcp-brief-checks.md`. Consolidation does not establish live acceptance.

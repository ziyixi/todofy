# Day brief acceptance after deploy

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: personal-mcp
Check: owner: run live day_brief({}) and day_brief(mode=light) from Claude

## Remaining

1. After the Personal MCP deploys, a live `day_brief({})` from Claude answers every section with `unavailable`
   empty, and `day_brief({mode: "light"})` is `none` when no new mail needs action and no notice is due.
2. The owner saves the updated Claude skill (`personal-mcp/claude/skills/personal-cloud/SKILL.md`, which also carries
   the mail de-noise and action-notice changes) in claude.ai; the connector lists `day_brief`, `plan_set_bet` and
   `mail_dismiss`.
3. Duet's morning brief (07:30 PT) and light reads use `day_brief` instead of separate reads; that switch is tracked
   with the Duet schedule change.

Archive this file once 1 and 2 are observed.

## Disposition

The outstanding checks moved to `handoff/mail-mcp-brief-checks.md`. Consolidation does not establish live acceptance.

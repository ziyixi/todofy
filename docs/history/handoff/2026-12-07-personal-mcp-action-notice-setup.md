# Refresh Personal Cloud MCP skill and tools for action notices

Branch: none
Status: merged
Archived: 2026-12-07

## Remaining

1. After `personal-mcp` deploys with `action_notice_get` and `action_notice_confirm`, the owner re-uploads `personal-mcp/claude/skills/personal-cloud/SKILL.md` in claude.ai and refreshes the Personal Cloud MCP connector tool catalog so Claude and Duet discover the two new tools.
2. Optionally add a scheduled Duet check calling `action_notice_get({})` so due action notices push to Claude/Duet while idle checks remain silent, then archive this file.

## Outcome

- Item 2 is replaced by `day_brief` (2026-12-07): action notices are part of the day brief (`action_notices`,
  speak reason `action_notice_due`), so no separate scheduled check is added.
- Item 1, the skill re-upload, is carried by `handoff/day-brief-acceptance.md` together with the later skill changes.

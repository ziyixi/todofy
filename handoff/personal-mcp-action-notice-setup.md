# Refresh Personal Cloud MCP skill and tools for action notices

Branch: none
Status: follow-up
Updated: 2026-12-06

## Remaining

1. After `personal-mcp` deploys with `action_notice_get` and `action_notice_confirm`, the owner re-uploads `personal-mcp/claude/skills/personal-cloud/SKILL.md` in claude.ai and refreshes the Personal Cloud MCP connector tool catalog so Claude and Duet discover the two new tools.
2. Optionally add a scheduled Duet check calling `action_notice_get({})` so due action notices push to Claude/Duet while idle checks remain silent, then archive this file.

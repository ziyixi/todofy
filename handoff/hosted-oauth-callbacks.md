# Allow ChatGPT connector-specific OAuth callbacks on all three MCP connections

Branch: fix/mcp-chatgpt-oauth-callback-prefix
Status: in-progress
Updated: 2026-12-21

## Work

Keep both fixed hosted redirects and allow the per-connector ChatGPT path during dynamic registration. Keep loopback disabled, leave audiences and policies intact, and keep event delivery frozen.

# Allow ChatGPT connector-specific OAuth callbacks on all three MCP connections

Branch: fix/mcp-chatgpt-oauth-callback-prefix
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Keep both fixed hosted redirects and allow the per-connector ChatGPT path during dynamic registration. Keep loopback disabled, leave audiences and policies intact, and keep event delivery frozen.

## Evidence

Both OAuth configurations failed the new assertions before the change. All 47 Bazel checks passed, including infrastructure validation, MCP, audit, docs and handoffs. The checks rejected ten substitutions covering broader paths, hosts and wildcard positions. After merge, verify the automatic infrastructure apply and its follow-up comparison. Interactive connection still requires the owner.

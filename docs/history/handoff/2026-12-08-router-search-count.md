# Router prices only completed web searches

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- Why: the Console's cost page (2026-12-08, month to date) billed 137 web searches ($1.37), while Router's records for
  the Newsletter's Claude runs of 12-05..12-07 implied about 311 (from `estimated_cost_microusd` minus token cost).
  Token cost matched the Console within cents, including Haiku's over-100k rate card, which Router already prices per
  iteration (about $0.1 a day). So Router's high Anthropic estimate came from the search count, not from tokens.
- `providers/claude.ts` counts each response's successful `web_search_tool_result` blocks (a resumed turn's message
  holds only its own blocks; failed searches are not billed) and `providers/usage.ts` prices the smaller of that and
  `server_tool_use.web_search_requests`.
- Router design "Anthropic estimate" records the finding.

## Evidence

- Router vitest for pricing and providers (82 tests, including a paused turn with one completed and one failed search
  under a reported count of two per request), tsc and eslint pass.

## Left

- After the next Newsletter run, Home's "Anthropic 本月 Router 估算" should move by about what the Console's cost page
  shows for that day.

# The first release of Personal MCP that waits

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: personal-mcp
Check: owner: none; an agent sees one release wait and go on

## Remaining

1. After the release, any `schedule_*` call of the main connection writes the first `busy-times.json`. Until then a
   release warns `RELEASE_BUSY_TIMES_UNREADABLE personal-mcp PROVIDER_HTTP_404` and goes on.
2. See one real release wait and go on: dispatch CI with `app=personal-mcp` so that Deploy reaches the release in a busy
   time. Expect `RELEASE_WAITS` in its preflight, a run of Deploy resume, and the release after the time is over.

[How it works](../docs/ci-cd.md#busy-times).

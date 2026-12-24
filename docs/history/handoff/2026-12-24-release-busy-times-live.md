# The first release of Personal MCP that waits

Branch: none
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: personal-mcp

Seen in production on 2026-12-24, around the alarm at 07:30 in Los Angeles (busy from 07:20 to 07:40):

- The release that brought the change, at 07:25, found no list yet: it warned
  `RELEASE_BUSY_TIMES_UNREADABLE personal-mcp PROVIDER_HTTP_404` and went on. One `schedule_list` of the main connection
  afterwards was enough for the list to be there.
- The next release reached its preflight at 07:36:59 and printed `RELEASE_WAITS personal-mcp until=2026-12-24T15:40:00Z`.
  Deploy ended green, `desired.json` said `due` with no failure, and Deploy resume waited beside it.
- At 07:40:01 Deploy resume started Deploy, which released Personal MCP by 07:41:33 without anybody's help, and then
  started Deploy state.

Nothing remains. [How it works](../../ci-cd.md#busy-times).

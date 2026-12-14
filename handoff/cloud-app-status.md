# One app's cached status for the Claude connection

Branch: claude/project-thread-tdw92e
Status: in-progress
Updated: 2026-12-14

## Done

- `HomeService.ReadAppStatus({entry})` (proto/dashboard/mcp/v1): one registry entry's card of the ops view
  (`AppDetail`: last status attempt and last ops-v1 answer with every counter, mode, signal and guard), `app` null for
  an id Home reads no status for, and `entries` listing the ids it does. HomeState reads the stored statuses only
  (`appDetails` in views.ts, shared with the ops view) and calls no app.
- Personal MCP main connection: read-only tool `cloud_app_status({app})` over it, so a Claude session can check an
  app's new counters or signals without Home's web page. `cloud_status` is unchanged. Claude's skill names the tool;
  ChatGPT's copy stays frozen with the push path.

## Remaining

- Merge after `CI gate` is green.

## Evidence

- Local Bazel: Home and Personal MCP typecheck, lint, entrypoint, runtime HomeState and tool tests.

## After release

- `cloud_app_status({app: "tasks"})` from a new Claude session answers Tasks' counters.

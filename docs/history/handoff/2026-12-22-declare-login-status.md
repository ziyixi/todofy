# Declare the login and status plugins in the last three applications

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Tasks names the plugin `login`, Mailsort and Model Router name `login` and `status`, in `app.toml` and in
  `worker_sources`. All three already ran the shared code (`packages/edge-auth`, `packages/ops-kit`), so no bundle, access
  rule or path that works without a login changes. Tasks keeps its Mac app's service token as it was.
- Each passes the plugins' ready fault tests (`loginFaults`, `statusFaults`).
- The status test found a gap in Model Router: its status threw while D1 failed and had no time limit while D1 was silent,
  so Home only saw an app that does not answer. It now reads within 8 s and answers `down` with `status_unavailable`.

## Left as it is

- Personal MCP has no `login` plugin: the assistants' connections are checked against audiences of their own, not by the
  owner-app preset.
- Model Router has no `second_copy`: its app.toml opts out (request logs are not copied).

## Checks

Fault, unit, runtime, type and lint tests of the three Workers pass locally.

After the release: Home reads the three apps' status as before (health, last backup), and each page still sends a visitor
without a login to Access.

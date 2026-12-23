# Codex does the scheduled runs

Branch: claude/project-thread-jmwdfz
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

- Owner decisions of 2026-12-23: for a trial period Codex has full charge of the project's five scheduled runs, with no
  "only when Claude stopped" logic; and two of them, the private application's review and the security recheck, may use
  the connection the owner signed in to in ChatGPT, for a short list of tools.
- `.codex/README.md` allows that one way in beside the service tokens and names the tools. `docs/scheduled-runs.md` says
  who does the runs and what differs. The connection table of Personal MCP points to it.
- The alternative, a service token confined by the Worker, needs an infrastructure apply and a fingerprint for every
  read of the token, so an unattended run on the Mac could not use it.

## Checks after the merge

- None in production: documents only. The thread that keeps the hand-over folder switches off the project's own tasks
  once Codex's exist.

## Taken back the same evening

- The owner took the runs back after trying it (2026-12-23 04:41 UTC): scheduling in Codex was hard to use and unclear.
  The project's own tasks are on again and Codex's five are gone. `.codex/README.md`, `docs/scheduled-runs.md` and the
  connection table of Personal MCP read as before.
- Worth having before the runs go to another agent again: one place where the owner sees what is scheduled, what ran and
  what came of it.

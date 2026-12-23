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

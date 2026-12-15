# Scheduled workflows: first green drill after the fix

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: ci, dashboard
Check: actions: account-drill.yml since=2026-12-16 branch=main

The new-account drill failed on `main` from 2026-12-15 on an accessibility finding in Fleet's tables (fixed the same
day), and Home now reads every workflow listed in `config/github-workflows.toml`
([archive](../docs/history/handoff/2026-12-15-scheduled-workflows.md)).

## Remaining

1. The drill's next run on `main` (weekly on Thursday, or a push that changes the rebuild path) succeeds, and Home's
   `actions_account_drill_failed` item resolves.

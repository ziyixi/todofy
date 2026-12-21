# Scheduled workflows: first green drill after the fix

Branch: none
Status: merged
Archived: 2026-12-21
Area: ci, dashboard
Check: actions: account-drill.yml since=2026-12-16 branch=main

The new-account drill failed on `main` from 2026-12-15 on an accessibility finding in Fleet's tables (fixed the same
day), and Home now reads every workflow listed in `config/github-workflows.toml`
([archive](../../../docs/history/handoff/2026-12-15-scheduled-workflows.md)).

## Remaining

1. The drill's next run on `main` (weekly on Thursday, or a push that changes the rebuild path) succeeds, and Home's
   `actions_account_drill_failed` item resolves.

## Auto-archived

- 2026-12-21: probe satisfied (account-drill.yml succeeded on 2026-12-21 (7 run(s) >= 1)).

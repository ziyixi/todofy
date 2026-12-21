# New account drill: first scheduled run in CI's groups on main

Branch: none
Status: merged
Archived: 2026-12-21
Area: ci, rebuild
Check: actions: account-drill.yml since=2026-12-15 branch=main event=schedule

## Done

The new-account drill (`.github/workflows/account-drill.yml`) now rebuilds the checkout once in a plan job and runs the
affected tests in CI's groups, one job each, behind a gate (archive `2026-12-14-account-drill-shards.md` under
docs/history/handoff). The archive records the wall time measured on the branch's own run.

## Remaining

A weekly scheduled run on `main` (Thursdays, 10:41 UTC) must succeed with the sharded jobs: plan, every planned group and
the gate, and Home must show no `actions_account_drill_failed`. The `Check:` above closes this file once such a run
succeeds. If it fails, read the gate's and the failing group's log: a fixed code from `drill_shards.py` (for example
`SHARDS_DO_NOT_COVER_THE_PLAN` or `TREE_DIGEST_MISMATCH`) names the guard that stopped it.

## Auto-archived

- 2026-12-21: probe satisfied (account-drill.yml succeeded on 2026-12-17 (1 run(s) >= 1)).

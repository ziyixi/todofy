# Accept the automatic infrastructure apply and Home's 发布 tab

Branch: none
Status: merged
Archived: 2026-12-15
Area: infra, reconcile, dashboard
Check: actions: infra-auto-apply.yml since=2026-12-15 branch=main min=1

## Done

`docs/history/handoff/2026-12-15-release-annealing.md`: Infra auto apply applies a merged infrastructure change after
the reconcile finds it and holds deletes, replacements, forgets and vanished objects; Home watches it and Deploy state;
Home's read-only 发布 tab shows the `deploy-state` ledger beside `main`.

## Remaining

- The first reconcile on `main` that finds drift starts Infra auto apply: its log shows the selection line
  `INFRA_AUTO ...`, a plan that removes nothing ends `apply: done`, and the reconcile check it dispatches passes. A
  held plan ends `state=held` and leaves the reconcile red until a reviewed Infra apply. The probe above archives this
  file after the first successful run.
- Once Home is live (private lane), its 发布 tab shows the ledger as read (not `missing`) within about 20 minutes, and
  each unit's state matches `main`'s newest CI. Deploy state on `main` is green once the variable declarations match.

## Auto-archived

- 2026-12-15: probe satisfied (infra-auto-apply.yml succeeded on 2026-12-15 (8 run(s) >= 1)).

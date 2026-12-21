# Automatic dependency upgrades: first runs

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: ci, dependencies
Check: owner: observe first scheduled Renovate PRs and verify lockfile checks

## Seen

- 2026-12-12: the Renovate app is installed on this repository only; its first run opened the "Dependency
  Dashboard" issue without an onboarding pull request, and two green security pull requests were squash-merged by
  Renovate itself.

## Remaining

1. A green minor/patch group is squash-merged by Renovate itself after `CI gate` in its Monday window; `deps:pass`
   groups open no pull request and wait under "Pending Approval" on the dashboard.
2. The weekly scheduled Claude run (Mondays 13:23 Pacific) follows
   [docs/dependency-upgrades.md](../../../docs/dependency-upgrades.md): after it no `renovate[bot]` pull request is open
   (except a security fix that cannot land, named in the report) and the Dependency Dashboard is the only Renovate
   issue; a run that changed something leaves a `run_report` that the next morning brief relays.

Archive this file once 1 and 2 are observed.

## Disposition

Renovate merged routine upgrades after the gate, including #895. The scheduled process described above was replaced in #887. The current dependency runbook covers grouped lock refreshes and failing upgrades.

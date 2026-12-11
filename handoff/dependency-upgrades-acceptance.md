# Automatic dependency upgrades: first runs

Branch: none
Status: follow-up
Updated: 2026-12-11

## Remaining

1. The Mend-hosted Renovate app is installed on this repository only (the private repository has no version pins of
   its own); its first run opens the "Dependency Dashboard" issue and grouped pull requests within its schedule
   (00:00–05:59 Pacific) without an onboarding pull request.
2. A green minor/patch group is squash-merged by Renovate itself after `CI gate`; a red one or a `deps:pass` group
   waits for the scheduled runs.
3. The two scheduled Claude tasks exist (daily check, upgrade pass on the 1st and 15th) and their first runs follow
   [docs/dependency-upgrades.md](../docs/dependency-upgrades.md); a run that changed something leaves a `run_report`
   that the next morning brief relays.

Archive this file once 1 to 3 are observed.

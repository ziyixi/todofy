# Runners for main while many branches run

Branch: claude/project-thread-ckix7m
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `tools/bazel/ci/branch_slots.py`: while at least 10 runs are unfinished, a branch run's heavy jobs take 16 shared
  concurrency groups that keep waiting jobs in order (`queue: max`), so they stay out of the account's queue and `main`
  finds runners. Nothing is cancelled or skipped, and `main` never shares.
- `ci.yml`, `private-check.yml` and `vps-drill.yml` give each heavy job its slot, or a group of its own.

## Evidence

- 2026-12-21, 22:30Z to 00:20Z: the `main` run of c4af4fc4 took 67 minutes; its jobs waited 5 to 20 minutes each for a
  runner, once per stage.
- A replay of that period's 1,038 jobs through a first-in, first-out pool of 20 runners gave 46 minutes at the median
  for a `main` release chain (67 at p90) and 26 for a branch run. With the slots: 18 (23) and 22, the slowest tenth of
  the branch runs 56 instead of 50. With 40 runners: 16 (17) and 8.

## After the merge

- During the next burst, read `BRANCH_SLOTS crowded=true` in a Changes log and compare how long `main`'s jobs wait.
- Branches that have not merged this `main` yet still queue as before.

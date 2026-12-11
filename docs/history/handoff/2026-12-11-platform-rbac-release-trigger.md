# Let a change to the observer's discovery role alone select a platform release

Branch: claude/project-thread-jczo2x
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `//platform:release` (tagged `release:image:platform`) lists `platform/k3s/observer-discovery/*.yaml`, so the Target
  Determinator selects a platform release when only that role changes. CI's Observer workload access job applies the
  role only on a platform release, and #505's RBAC-only change was never applied (platform_deploy=false).

## Remaining

- After merge: this commit's own main run selects platform and applies the role (CronJobs listed); check Fleet's
  inventory state is `observed` with CronJob rows.

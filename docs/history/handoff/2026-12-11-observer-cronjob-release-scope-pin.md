# Pin the release scope's grant of the observer's CronJob list

Branch: claude/project-thread-jczo2x
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit whose routine release scope also holds `batch cronjobs list`.
  #466 added that rule to `platform/k3s/observer-discovery/rbac.yaml`, and RBAC refused the platform release's apply
  of the role (`K3S,FAILURE,DIFF_PERMISSION`) because the release identity did not hold the grant itself, so every main
  run with a platform deploy stopped at Observer workload access.
- The private manifests test now reads the public observer discovery role and fails while the release scope lacks any
  of its grants, so the next rule fails in Private Bazel instead of in production.
- The pin also carries a private fix to the clock contract test (`sessions.at(-1)` guarded): the public TypeScript
  floor refused its indexed access, which failed every pin past the research clock's private commit.
- The private commits are on the private main (squash merges) before this PR merges.

## Remaining

- After merge: Private administration `k3s-plan`, then `k3s-apply` (the release scope is applied only by the
  administration user), then re-run main's platform release.

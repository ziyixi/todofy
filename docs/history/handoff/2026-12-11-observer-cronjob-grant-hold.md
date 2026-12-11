# Hold the observer's CronJob list until the cluster's release scope holds it

Branch: claude/project-thread-jczo2x
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `platform/k3s/observer-discovery/rbac.yaml` drops `batch cronjobs list` again (and the bootstrap test's copy).
  The platform release applies that role as the release identity, which RBAC lets write only grants it holds; the
  private release scope now lists CronJobs (#473's pin) but is applied only by Private administration, which has not
  run yet. Until then every main run with a platform deploy failed at Observer workload access.
- The observer keeps asking for CronJobs: refused, it reports its inventory as incomplete (Fleet's info signal
  `workload_inventory_incomplete`) and still lists Deployments.

## Remaining

- After Private administration `k3s-plan` and `k3s-apply` of the release scope: restore the rule (revert this PR).

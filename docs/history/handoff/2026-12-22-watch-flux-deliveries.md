# Home hears when a new version does not reach the cluster

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Flux takes each VPS service's release, and the settings of private applications, by itself. When it could not take or
apply one, the workloads went on with the version from before, and nothing said so: Deploy sees only its own release,
and nobody watched the settings.

## Done

- The observer reports each Flux `Kustomization` that carries the workload label as a job row of `fleet-report-v1`
  (`platform/src/personal_cloud/observer/deliveries.py`). A run is a version Flux was given. Refused in two reports in a
  row is a failed job, so Home opens the item it opens for a failed CronJob (`workload_job_failed`, with
  `job_<name>_delivery`). A release on its way is none.
- The source counts too: one that cannot be read or verified leaves its `Kustomization` ready on the old version.
- `jobs` holds 32 rows instead of 24: the CronJobs and deliveries of today are 23.
- The observer may list these kinds in `flux-system` and nothing else (`flux-observer` in
  `platform/flux/controllers/access.yaml`).

## After the merge

1. Private administration, `k3s-apply` of `platform/flux/controllers`, then of `platform/flux/releases`. Until the first
   the observer cannot list the objects and Fleet says that its inventory is incomplete (info).
2. Fleet lists five deliveries (four services and K3s), each with the time of its last version.

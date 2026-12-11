# Fleet shows VPS workloads by app, with CronJobs and generic alerts

Branch: claude/project-thread-jczo2x
Status: ready-to-merge
Updated: 2026-12-11

## Done

- Observer (`platform/src/personal_cloud/observer/discovery.py`): also lists labelled CronJobs (read-only `batch
  cronjobs list` in `platform/k3s/observer-discovery/rbac.yaml`) and reports each row's app (`app.kubernetes.io/part-of`)
  and kind. A CronJob row carries its last scheduled run: active → `starting`, scheduled after the last success →
  `degraded`, suspended → `stopped`, else `ready`; times, `suspended` and `active_count`, never its schedule. At most 32
  rows; unreadable CronJobs make the inventory `truncated`.
- Contract `fleet-report-v1` (`proto/fleet/telemetry/v1/host_report.proto`): optional `app`, `kind`, `suspended`,
  `last_schedule_time`, `last_success_time`, `active_count`; `max_items` 16 → 32; fixture `workload_apps.json`.
- Fleet Worker: generic codes from the inventory alone (`workload_unready` warning after 10 minutes, `workload_job_failed`
  warning, `workload_inventory_incomplete` info) and counters `workloads`, `workloads_unready`, `jobs_failed` on Fleet's
  own status. Fleet's UI groups the workload table by app; public app names come from the generated region `vps-apps`
  in `fleet/web/src/apps.ts` (`tools/service-catalog/catalog.py`), a private app shows its id.
- Home: labels and guidance for the three codes; the codes are in `fleet/app.toml` `app_only_signals` and the ops-v1
  signal table.
- The private pin moves to the private revision that labels every private k3s workload, and the workload rule now holds
  for the private applications too (the temporary off switch is gone).

## Deploy order

Fleet's Worker must accept the new report fields before the observer sends them: main's pipeline applies the discovery
RBAC and releases Fleet before the VPS release updates the observer (fleet/observer/README.md).

## After merge

- Fleet's page shows the workloads under their apps, CronJob rows with last run/success; Home's server tile has no
  workload alert while everything is ready.
- The private workloads' labels reach the cluster with each private application's next release.

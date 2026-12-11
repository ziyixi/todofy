# Every VPS workload names its app, so Fleet can show it there

Branch: claude/project-thread-jczo2x
Status: merged
Archived: 2026-12-11

## Done

- `tools/service-catalog/completeness.py`: every k3s Deployment, StatefulSet, DaemonSet and CronJob carries Fleet's
  alias (`fleet.ziyixi.science/workload`, on itself and its Pods, unique) and `app.kubernetes.io/part-of` naming an
  app.toml id that declares `[platform.vps]` (the label may come from the directory's `kustomization.yaml`). Findings
  `PLATFORM_WORKLOAD_UNLABELLED`, `PLATFORM_WORKLOAD_UNOWNED`, `PLATFORM_WORKLOAD_DUPLICATE`, in the one completeness
  gate (`//tools/service-catalog:completeness_test`).
- `platform/k3s/newsletter/*.yaml`: the seven public workloads name their app (`newsletter`, `codex-gateway`,
  `platform`). The deployment daemon keeps the labels it does not set itself, so the next platform release applies them;
  no Pod restarts for a label on the workload object.
- The private applications' side of the rule is written and tested but off (`PRIVATE_WORKLOADS_CHECKED = False`): the
  pinned private revision does not carry the labels yet, and turning it on now would fail every run's private check.

## Next

- Turn `PRIVATE_WORKLOADS_CHECKED` on in the pin PR that first carries the private labels.
- The observer reads the part-of label and CronJobs; Fleet groups workloads by app and raises generic workload signals.

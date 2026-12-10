# The private applications follow the same platform rules

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `completeness.py`: the rules split into parts another repository can run: `declaration_findings` (what a profile
  needs, opt-outs, pending handoffs, covers), `job_findings` and `ownership_findings` over k3s manifests
  (`manifest_objects`). `--private <checkout>` applies them to the private repository: an application is a directory
  with an `app.toml`; its Worker configs, k3s manifests, installer volume claims and sources are the evidence; any Worker
  config, workload, backup or drill CronJob or volume claim outside a declaring directory is a finding. CI prints
  finding codes only (`--names` for a local run).
- `catalog.py`: a `process` backup (the app's own process writes it; reports `backup_stale`), `job` on a `by = "self"`
  drill (the CronJob that runs it, which then owns it), and `[platform.vps]` on any app whose data lives on the VPS.
- private-check.yml runs the check on the pinned revision before the private targets; the pin moves to the revision
  whose applications declare their capabilities.
- docs/service-catalog.md "Platform capabilities": the new forms and the private applications' rules.

# A release writes a missing secret its own deploy step produces

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Done

- `tools/cloud-release/cloudflare.py`: a desired secret with `source: deploy` that the live Worker lacks is
  `DEPLOY_SECRET_MISSING`, not `SECRET_MISSING`; it is not in `control.MANUAL`, so preflight reports it as repairable
  and the release's deploy step writes it. Secrets from a Worker's secret manifest lose `source` in
  `release_inputs` and stay `SECRET_MISSING` (manual), as do `source: manual` secrets.
- Why: Storage's first release with the derived `VPS_BACKUP_KEY` (#348) stopped at preflight with
  `REPAIR_MANUAL_REQUIRED` (`SECRET_MISSING` for a secret only that release could write).
- `tools/cloud-release/README.md` names the new reason; `tests/test_release.py` covers the three cases and checks that
  Storage's inputs keep `source: deploy` for the derived key.

## After release

- Main CI's Storage deploy writes `VPS_BACKUP_KEY`; Storage's status then carries `vps_backup_age_hours` once the
  VPS CronJob's first run (11:20 UTC) commits a manifest.

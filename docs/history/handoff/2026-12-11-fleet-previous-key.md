# Fleet and Storage accept a previous Fleet report key

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- Fleet's receipt route (`fleet/worker/src/receipt.ts`) verifies a report against `REPORT_HMAC_KEY` and, when set,
  `REPORT_HMAC_KEY_PREVIOUS`; the previous key counts only beside a valid current key.
- Storage's VPS backup client (`storage/worker/src/vps-backup.ts`) is admitted under `VPS_BACKUP_KEY` or, beside it,
  `VPS_BACKUP_KEY_PREVIOUS`, which `storage/deploy/deploy-vars.mjs` derives from the optional GitHub secret
  `FLEET_REPORT_HMAC_KEY_PREVIOUS` the same way as the current key; the code backup's client
  (`storage/worker/src/code-backup.ts`) likewise under `CODE_BACKUP_KEY` or `CODE_BACKUP_KEY_PREVIOUS`. The Worker's
  machine gate (`storage/worker/src/machine-gate.ts`) hashes both previous slots beside their current keys.
- The shared deploy core (`tools/cloud-config/worker-deploy.mjs`) has `clear` rows: while the input is unset the deploy
  uploads one space, so an emptied slot is emptied on the Worker at the next deploy. Fleet's previous key is such a
  row; Storage's two derived previous keys are `clear` derived rows.
- `release-fleet` and `release-storage` pass the new optional secret; Fleet's secret manifest, `worker-release.yml` and
  Home's drift baseline are regenerated. `storage/docs/vps-backup.md` and `storage/docs/code-backup.md` describe the
  slots.

## Next

- After the first Fleet and Storage releases: [the acceptance follow-up](../../../handoff/fleet-previous-key-acceptance.md).

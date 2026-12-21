# Drop the legacy shared secret manifest fallback

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: platform, ci
Check: owner: remove legacy shared secret manifest fallback after cutover check

## Done

Each Worker has its own generated secret manifest, `tools/cloud-config/secrets/<worker>.json`, and only that Worker's
deploy library depends on it. `control.release_inputs` (`tools/cloud-release/control.py`) still falls back to the
removed shared `tools/cloud-config/worker-secrets.json`, because reconcile's repair and check run the current
`control.py` against older last_good sources.

## Remaining

Once every Worker's last_good source contains `tools/cloud-config/secrets/` (each app has released at least once after
the per-Worker manifests landed), remove the fallback and the legacy-layout fixture in
`tools/cloud-release/tests/test_drift_acceptance.py`, then archive this file.

## Disposition

For every verified Worker release source the selected Worker has its own manifest. The shared fallback is retired. A missing declaration still stops the release.

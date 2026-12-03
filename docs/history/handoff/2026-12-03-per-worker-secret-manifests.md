# Per-Worker secret manifests

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

The shared `tools/cloud-config/worker-secrets.json` is replaced by one generated manifest per Worker,
`tools/cloud-config/secrets/<worker>.json`, each its own Bazel target. Each deploy library depends only on its own
manifest, Home's CLIs on `:home`, so changing one Worker's declared secrets selects that Worker's release plus Home
(whose `drift-desired.json` lists every Worker's names) instead of all 14. The builder lives in `generate.py`, so
`cloud_profile.py` and the VPS release identity are unchanged. `test_drift_desired.py` checks that each deploy wrapper's
package names its manifest.

## Evidence

Bazel query: each of the 15 manifests reaches only its own release; a scratch optional secret on one app selected only
that app and Home. Merging redeploys the 14 Worker releases once; no image, VPS or private release is selected.

## After release

The 14 Worker deploys and the same-SHA reconcile should pass. Removing `control.py`'s legacy fallback continues as the
`secret-manifest-legacy-fallback` follow-up.

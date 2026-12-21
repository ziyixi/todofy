# Accept the release job and dependency check changes on natural runs

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: ci, reconcile
Check: owner: confirm secret masks and token expiry checks on scheduled reconcile run

## Done

Merged as `docs/history/handoff/2026-12-11-ci-supply.md`: per-value masks for Worker secret maps, a token expiry
check in the daily reconcile, credentials for private operations only where used, no shared cache restored into
release jobs, an opt-in credential handoff export in Infra apply, sealed private failure output, image provenance
attestations and a daily dependency audit.

## Remaining

1. The next daily Personal cloud reconcile: both "Check the ... token's expiry" steps print
   `{"event":"infra_token","status":"ok",...}`.
2. The next Worker release on `main` passes, and so does the next Mail Hero release (with `CF_DEPLOY_TOKEN`).
3. The next VPS image publication: `gh attestation verify oci://<image>@<digest> --repo ziyixi/todofy` passes for
   each published image.
4. The first scheduled Dependency audit run prints `DEPENDENCY_AUDIT_OK`. A later failure prints only
   `DEPENDENCY_AUDIT_NEW_FINDINGS new=<n>`; name the findings locally (`docs/dependencies.md`).
5. The next private operations run that keeps infrastructure inputs (for example `verify`) and one that does not
   (for example `publish`) both pass.
6. If a private check fails meanwhile: its log shows only fixed codes, counts and label hashes, and the run has a
   `private-failure-logs-<job>-<index>-<attempt>` artifact that the private repository's helper opens.

## After release

Archive this file once items 1 to 4 are observed. Fix forward in a small pull request if a step fails.

## Disposition

The scheduled token checks and dependency audit passed. Worker releases and image verification passed. CI log follow-up is tracked under ci-reconcile-live-checks.

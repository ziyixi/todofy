# Keep verified public services on equivalent builds

Branch: codex/h19-content-check
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: deploy-state, release

## Change

The desired-state controller can keep the verified image, source and Pod template for Books Convert, Codex Gateway, KV Store or Newsletter. It records the newer checked commit and run under `same`. The next push compares with the version that actually runs. If the receipt ceases to match, the newer source goes back through normal image pinning and release selection.

- The existing green-run selection and image provenance checks stay in force. Reuse needs the exact running workload and digest, a verified release with no newer pending receipt, and matching deployment directory and application declaration.
- Both image configurations and all layers count. Only each revision label and the corresponding `source_sha` in the final build metadata file are normalized. An unrecognized layout, corrupt layer, missing object or unavailable comparison leaves the normal release path in place.
- Platform always proceeds through its own release checks, including access and Secret synchronization. The four eligible services use previously installed resources. A change to their declared references counts as a change. After separate owner maintenance, explicitly dispatch the service or use the existing restart procedure. A dispatch keeps the latest requested source and demands fresh verification.
- No new permission, private release change or live comparison is included.

## Local evidence

- The original controller selected a release for a revision-only rebuild. An earlier dispatch also lost the newer equivalent source. Both cases now pass, including a dispatch with no usable creation timestamp.
- Synthetic OCI and Docker v2 images covered program, login, permissions, environment and command changes, a commit string in an unrelated field, unreadable metadata, incorrect digests, unknown formats and oversized identity layers. Tests also check that the anonymous pull token is local to a package comparison and stays off redirects.
- `bazel test --jobs=2 --local_test_jobs=1 --nocache_test_results //tools/deploy-state:check //tools/flux-release/tests:check //tools/container-release:build_identity_test //.github/scripts:audit_test //.github/scripts:docs_test` passed. The state suite includes 14 comparison tests. Inputs were synthetic or checked-in files. No real registry, account or production state was read.

## Integration and follow-up

This change is independent of application releases. Keep the existing release permissions, hold and failure rules. On a later ordinary release, use the usual checks to confirm the observed receipt still identifies the running image, and that the newer checked source is recorded only when all comparison evidence agrees.

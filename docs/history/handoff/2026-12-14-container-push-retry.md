# Retry transient docker push failures in container image publisher

Branch: fix/container-push-transient-retry
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Added `push_image` and `is_transient_push_error` in `tools/container-release/image.py` so `image.py publish` retries transient registry and transport failures (such as GHCR `unknown blob`, `BLOB_UPLOAD_UNKNOWN`, 429/5xx HTTP errors, EOF, and connection/TLS timeouts) up to 4 attempts with exponential backoff (`2s`, `4s`, `8s`) while failing immediately on authentication or client errors.
- Added unit tests in `tools/container-release/test_build.py` covering backoff retries, fail-fast on non-transient errors, retry exhaustion, and output forwarding.
- Updated `tools/container-release/README.md` to document the bounded retry policy.

## Remaining

None.

## Merge order

Standalone public fix on top of `main`.

## Evidence

- `bazel run //:format_py` on touched files, `bazel test //tools/container-release:build_identity_test //handoff:check //.github/scripts:docs_test`, `handoff_check.py`, `handoff_privacy.py`, and `check_paths.py`.

## After release

Verify `CI and deploy`, `Private lane`, and same-SHA `Personal cloud reconcile` succeed with zero drift.

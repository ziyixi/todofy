# Pin private submodule weekly schedule fix

Branch: fix/pin-private-weekly-schedule
Status: merged
Archived: 2026-12-08

## Done

- Pinned the `private` gitlink to private `main` (`990578584ff3d7a70ef957bef8116b77baa954d6`); private implementation and verification details remain in the private repository's archived handoff.

## Verification

- `bazel test //handoff:check`: passed locally.
- `python3 private/ci/handoff_privacy.py --public-root .`: 0 findings.
- `python3 private/ops/check_paths.py --parent . --cases dashboard/worker/test/fixtures/guarded-path-cases.json`: `GUARDED_PATHS_OK`.

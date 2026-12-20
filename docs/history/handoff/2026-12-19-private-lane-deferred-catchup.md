Branch: feat/private-lane-deferred-catchup
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: ci

## Done

- Added `released_state()` in `.github/scripts/private_source.py` to expose whether the newest verified `environment=private` deployment payload carries `deferred: true`.
- Updated `.github/scripts/private_lane.py` (`select`, `admit`, `settle`) and `.github/workflows/private-deploy.yml` so scheduled (`schedule`) and manual (`workflow_dispatch`) Private lane runs automatically require a catch-up release when `shadow_base == source` and the latest private release deferred a busy application, even when no new commits arrived on `main`.
- Added unit tests in `.github/scripts/test_private_lane.py`.

## Verification

- Local Bazel: `//.github/scripts:all`, `//tools/handoff:all`, workflow lint, and ruff check/format passed.

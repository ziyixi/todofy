# Shared caller model allowlist and private submodule sync

Branch: feat/model-allowlist-and-v5-auto-catch
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Completed

- Added `packages/model-router-client/src/caller-models.json` and `caller-models.ts` as the single source of truth for per-caller Model Router allowlists (`CALLER_MODELS`), re-exported from `@ziyixi/model-router-client` and covered by `packages/model-router-client/test/index.test.ts`.
- Wired `model-router/worker/src/catalog.ts` to read `CALLER_MODELS` directly from `@ziyixi/model-router-client` instead of duplicating caller allowlists, updating `model-router/worker/package.json`, root `pnpm-lock.yaml`, and Bazel build targets.
- Updated the `private` submodule pin to include private application updates (allowlist parity against `CALLER_MODELS` plus updated pipeline templates and automated weekly template catch-up; details recorded in `private/docs/history/handoff/`).
- Verified locally with `//packages/model-router-client:check`, `//model-router:check`, `//handoff:check_test`, private repo Bazel checks, and `private/ci/handoff_privacy.py`.

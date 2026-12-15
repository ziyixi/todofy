# The VPS daemon pulls its releases from the ledger

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci, deploy-state, platform

## Goal

Step 2b of the release controller (2a archived as `docs/history/handoff/2026-12-15-deploy-releases-everything.md`): the
VPS release daemon follows the same ledger as Deploy instead of only answering Deploy's calls. Deploy signs each VPS
release and writes it to `rollout.json` on `deploy-state`; the daemon reads that file itself and creates every signed
release it has not made, so it converges even when Deploy cannot reach it, and nothing else that can write the public
branch can release there.

## Done on this branch

- `platform/src/personal_cloud/deployment/rollout.py`: `signature` (HMAC-SHA256 under a key derived from
  `PLATFORM_DEPLOY_TOKEN`), strict `parse` (bad entries left out one by one), `Ledger.read` (raw.githubusercontent.com,
  64 KiB cap, no credentials, 404 = nothing yet).
- `controller.py`: `_body` shared by `create` and `_pull`; `step` pulls when no release is unfinished, at most every
  `[rollout] poll_seconds` (new section of `platform/intent.toml`, 120 s; `intent.py` parses it strictly), oldest entry
  first, one release per read; `pull_error` codes `ROLLOUT_UNAVAILABLE`, `_UNSIGNED`, `_REFUSED`. `router.py` passes
  `Ledger(config.repository, token)`.
- `tools/deploy-state/rollout.py`: `authorize` (main's CI green at the source via `control.require_green_ci`, not
  superseded via `control.forward_source`, images through `verified_images`, identity via `release_id`) and `publish`
  (read-modify-write of one unit's entry; keeps a later one; `state.publish` now takes a function of the branch's files
  so a concurrent commit is merged). `state.DESIRED_FILES` and `desired.py`'s keep set include `rollout.json`.
- `control.py`: `_require_ci_success` → `require_green_ci` (the old name is also `select_source`'s flag),
  `_forward_source` → `forward_source`.
- `.github/workflows/deploy.yml`: `vps-authorize` (production environment, `PLATFORM_DEPLOY_TOKEN` only, read
  permissions), `platform-rollout`, `codex-gateway-rollout`, `kv-store-rollout` (`contents: write`, no secret; the
  ordering waits moved here), and each `<unit>-deploy` needs its rollout job.
- Tests: `platform/tests/deployment/test_rollout.py` (shared signature vector, read, pull), convergence and router
  tests, `tools/deploy-state/tests/test_rollout.py` (same vector, authorize, publish, concurrent commit), workflow tests.
  Docs: deployment README "Convergence", `tools/deploy-state/README.md` "The VPS rollout", `docs/ci-cd.md`, `AGENTS.md`.

## Evidence

- Local Bazel: every `//platform/tests/deployment` test passes but the k3s acceptance (needs Docker); the
  `//tools/deploy-state` tests and the platform ruff checks pass. `.github/scripts` workflow tests pass but the ones that
  need the private submodule; mypy type test, ruff, actionlint and zizmor (offline, pedantic) are clean.

## After merge

Acceptance: `handoff/deploy-controller-acceptance.md` (the first VPS release after this lands writes `rollout.json`,
and the daemon's image runs this code once `platform` releases).

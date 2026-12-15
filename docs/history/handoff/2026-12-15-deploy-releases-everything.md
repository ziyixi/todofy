# Deploy releases every unit; CI only checks and builds

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci, deploy-state

## Goal

Step 2a of the release controller (step 1 archived as `docs/history/handoff/2026-12-15-deploy-controller-on.md`): CI
only tests, builds the Worker archives and publishes the VPS images; Deploy releases every unit from `desired.json`:
every Worker (`ui`, Fleet, Model Router and the Newsletter console included), Home, the website and the VPS services
(`platform`, `codex-gateway`, `kv-store`) from image digests it pins and checks. Step 2b (the VPS daemon pulls the same
`desired.json`) and step 3 (the private repository's own ledger, the 发布 tab reading `desired.json`) follow.

## Done on this branch

- `tools/deploy-state/desired.py`: `RELEASED_BY_CI` gone; `kind_of` (`vps`, `website`, `worker`); holds on any unit but
  Home. VPS entries get `images` (`attach_images`: tag `service-<commit>` → digest from GHCR, anonymous; provenance via
  `gh attestation verify --signer-workflow …/ci.yml --source-ref refs/heads/main --source-digest <commit>`; codes
  `DEPLOY_IMAGE_MISSING`, `_UNREADABLE`, `_UNVERIFIED`). `release_plan` writes `<service>_image`, `platform_gitlink`;
  `DEPLOY_IMAGE_UNPINNED`, `DEPLOY_VPS_DISABLED` (switches `VPS_DEPLOY_ENABLED`, `KV_STORE_DEPLOY_ENABLED` passed by
  name). Dispatches also follow `<service>-image-<commit>` artifacts.
- `tools/service-catalog/ci_jobs.py` + `catalog.py`: every Worker unit generated into `deploy.yml`; `VPS_WAITS`
  (Model Router after `codex-gateway`, Newsletter console after `platform`); `ci.yml` keeps only the archive uploads.
- `.github/workflows/ci.yml`: no release job and no resume inputs; images, the bootstrap bundle, the recipe's
  check-only preflights, the Home lane marker and the Recall extension stay. The name `CI and deploy` stays (other
  workflows follow it by name).
- `.github/workflows/deploy.yml`: hand-written `observer-access`, `services-tunnel-secret` (private release from the
  platform source and its pin), `platform-deploy` ("VPS deploy"), `codex-gateway-deploy`, `kv-store-deploy` (desired
  commit's tree, pinned digests, `vps-production`), `website-deploy` (dispatches a Website release unless one is in
  flight); `attestations: read` for record and read.
- `.github/scripts/private_lane.py`: `LOCK_WORKFLOW = "deploy.yml"`; the lane's `busy` reads Deploy runs.
- Tests rewritten for the move (bazel CI, private release/lane, wrangler configs, worker release, reconcile, deploy
  state, catalog). Docs: `docs/ci-cd.md`, `docs/rebuild.md`, `docs/service-catalog.md`, `tools/deploy-state/README.md`,
  root `AGENTS.md`, `config/deploy.toml`, Links AGENTS, relay README.

## Evidence

- Local: every `.github/scripts` test module passes but the ones that need the private submodule (fail on `main` too);
  `tools/deploy-state`, `tools/service-catalog` and `tools/bazel/ci` unit tests pass; ruff, actionlint and zizmor
  (offline, pedantic) are clean.
- Live reads (12-15): anonymous GHCR digests resolve for all four images; `gh attestation verify` passes for the
  platform image at its own commit and fails for another commit.

## After merge

Acceptance: `handoff/deploy-controller-acceptance.md`. Leftovers: `releases.py --resume/--resume-sha`,
`plan.py --resume-vps-release` and the `deploy-vps` action's `resume-release` input are unused now and can go;
`checks.json`'s CI deploy-job map is empty until the 发布 tab reads `desired.json`.

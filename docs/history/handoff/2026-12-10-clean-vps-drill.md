# Clean VPS drill: install a fresh runner and restore

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- `tools/vps-bootstrap/drill/` (README.md): a fresh Ubuntu 24.04 runner installed by this commit's bundle and
  images, with a local read-only registry (`registry.py`), a fake Storage over synthetic backups (`fake_storage.py`),
  synthetic inputs (`prepare_drill.py`) and the orchestration (`clean_host.py`: install, restored rows, backup round
  trip, idempotent second install) and a Router stand-in (`fake_router.py`: the catalog call Newsletter's startup check
  makes, over HTTPS with a CA made for the run). Offline tests (`//tools/vps-bootstrap/drill:check`, in `//tools/vps-bootstrap:check`)
  drive the fakes with the real backup and restore clients and load the drill's copy of a real rendered bundle.
- Workflow `.github/workflows/vps-drill.yml`: on pushes that touch the install path, weekly, on demand.
- Home reports a failed run on `main` (`actions_vps_drill_failed` in `ACTIONS_WORKFLOWS`, label and guidance).

## Remaining

- None in this branch. A failed weekly or path-triggered run on `main` shows in Home as `actions_vps_drill_failed`.

## Evidence

- First branch run: install, k3s, foundation, Secrets and the restore Job passed on the clean runner (the newest
  complete synthetic backup restored, 240 rows); Newsletter then refused to start because its startup check could not
  reach a Router (`.invalid`), which the Router stand-in now answers.
- Second branch run green in 89 s on the clean runner: install `complete_held`, the expected backup restored (240 rows,
  digest equal), Newsletter started (the Router stand-in answered its catalog call), the backup Job wrote one new
  complete backup (34 tables) with the same drill rows, and the second install printed `already_initialized`.
- `docs/rebuild-verification.md` has the clean-VPS row; `docs/rebuild.md` points to the drill.

- Local: `bazel test //tools/vps-bootstrap:check` (drill 6 tests), Home's Actions, digest and label tests, the
  Actions allowlist test, docs audit, shared-code ratchet.

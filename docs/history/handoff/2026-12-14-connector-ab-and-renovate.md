# Host connector A/B upgrade and Renovate tracking

Branch: wave4a-connector-ab-and-renovate
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Updated `platform/systemd/README.md`, `platform/k3s/newsletter/observer.yaml`, `platform/src/personal_cloud/observer/{host_components,systemd}.py`, and `platform/tests/bootstrap/test_boundaries.py` to support dual-slot host connector verification (`active-slot` -> `slots/{a,b}/cloudflared` and `cloudflared-platform@{a,b}.service`) while keeping backward compatibility with pre-A/B hosts (`cloudflared-platform.service` and `/usr/local/libexec/personal-cloud/cloudflared`).
- Added controlled single-file `.path` A/B slot upgrade (`tools/vps-bootstrap/connector_upgrade.py`, `cloudflared-platform@.service`, `cloudflared-platform-upgrade.path`, `cloudflared-platform-upgrade.service`) validating version/SHA-256, requiring HTTP 200 `/ready` plus `cloudflared_tunnel_ha_connections >= 2` before switching `active-slot`, and automatically rolling back failed candidates.
- Extended `Clean VPS drill` (`tools/vps-bootstrap/drill/clean_host.py`) to exercise both a good `.path` A/B rollout (`a -> b`) and a bad-binary automatic rollback (`b -> a` refused) on real systemd.
- Added Renovate tracking in `.github/renovate.json` and `docs/dependency-upgrades.md` for `platform/k3s/newsletter/services-tunnel.yaml` (automerge minor/patch/digest) and `platform/versions.json` (dashboard approval for weekly checksum + drill pass).

## Remaining

None.

## Merge order

Merged after Wave 3B PR 2 (`wave3b-cleanup-loopback-hostports`).

## Evidence

- Local Bazel tests pass for `//platform:check`, `//tools/vps-bootstrap/tests:check` (including `test_connector_upgrade`), `//handoff:check`, and `//.github/scripts:docs_test`; live systemd A/B rollout and bad-binary rollback verified in `Clean VPS drill`.

## After release

Verify `CI and deploy`, `Clean VPS drill`, `Private lane`, and same-SHA `Personal cloud reconcile` succeed with zero drift.

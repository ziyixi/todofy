Branch: deps/vps-host-binaries-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: platform

## Done

- Upgraded host `cloudflared` from `2026.8.2` to `2026.12.1` (SHA-256 verified) in `platform/versions.json`.
- Upgraded `kubectl` from `v1.36.1` to `v1.38.0` (Linux amd64 + macOS arm64 SHA-256s verified) in `platform/versions.json` and `MODULE.bazel`.
- Left `k3s` at `v1.37.1+k3s1` (its Linux-extracted `linux_amd64_data_sha256` / `linux_amd64_runtime_sha256` metadata will be updated on a Linux runner).

## Verification

- Local Bazel: `//platform:check`, `//tools/vps-bootstrap/...`, `//tools/handoff:all`, and `bazel mod deps --lockfile_mode=update`.
- CI: verified by `Clean VPS drill` + `CI gate`.

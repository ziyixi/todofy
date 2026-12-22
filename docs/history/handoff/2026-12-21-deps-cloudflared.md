Branch: claude/deps-host-binaries-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: platform

## Done

- Host `cloudflared` moved from `2026.12.1` to `2026.12.2` in `platform/versions.json`.
- `kubectl` is already the newest release. K3s moves in its own pull request, merged alone.

## Verification

- The pinned checksum is the one of the release's own Linux amd64 file, downloaded and run: it reports `2026.12.2`.
- CI: `Clean VPS drill` and `CI gate`.

## After the merge

- The host converge step of the next `Deploy` run takes the new binary; its result is `HOST_ALREADY_CONVERGED` once done.

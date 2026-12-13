# Update private submodule pin for KV store cluster activation

Branch: update-private-pin-kv-store
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Updated the `private` submodule pin to `99487e5` so the cluster administration operation resolves field-manager conflicts cleanly when registering `kv-store` in `platform-runtime-config`.

## Verification

- Local `//handoff:check` and handoff privacy scan (`0 findings`), plus GitHub Actions `CI gate`.

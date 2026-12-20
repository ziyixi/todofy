Branch: deps/node-ts-playwright-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dependencies

## Done

- Upgraded Node.js from `26.15.0` to `26.15.1` across `.node-version`, `MODULE.bazel`, `docs/dependencies.md`, and `docs/bazel.md`.
- Upgraded `@playwright/test` from `1.66.0` to `1.66.1` with official SHA-256-pinned Chromium headless-shell `r1260` (`161.0.8219.4`) and WebKit `r2413` (`27.2`) archives across `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `MODULE.bazel`, `MODULE.bazel.lock`, and `tools/bazel/browser/{BUILD.bazel,repositories.bzl,README.md}`.
- Added mobile viewport meta (`width=device-width, initial-scale=1`) and zero body margin to the synthetic `harness.html` host in `recall/extension/test/options-browser.mjs` so WebKit `r2413` hit-testing inside the `isMobile` iframe targets the submit button instead of its parent card section.
- Held TypeScript at `7.0.2` because `aspect_rules_ts 3.10.1` (latest on BCR) does not yet mirror `7.1.2` in `NATIVE_TYPESCRIPT_VERSIONS`.

## Verification

- Local Bazel: `//tools/bazel/test:all`, `//tools/bazel/browser:all`, `//tasks/web:ui_check`, `//recall/extension:check`, `//website:check`, `//dashboard/worker:typecheck`, `//tasks/web:typecheck`, `//packages/edge-auth:check`, `//.github/scripts:audit_test`, `//tools/handoff:all`.

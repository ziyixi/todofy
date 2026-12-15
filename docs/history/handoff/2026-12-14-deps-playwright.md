# Playwright 1.66.0

Branch: claude/deps-playwright-2026-12-14
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Weekly dependency run, dashboard item "Playwright": catalog `@playwright/test` 1.63.0 → 1.66.0 with the browser
  inputs it selects, per the coupled recipe in `docs/dependency-upgrades.md`.
- Chromium headless shell revision 1243 (Chrome 153) → 1259 (Chrome 160.0.8195.19) for macOS arm64 and Linux amd64 in
  `tools/bazel/browser/repositories.bzl`; WebKit revision 2359 → 2405 (27.2) for macOS 26 arm64 and Ubuntu 24.04 in
  `MODULE.bazel`. Versions come from playwright-core 1.66.0's `browsers.json`; URLs follow its download table. Each
  archive was downloaded and hashed; a second download gave the same hash, and the layouts match the old ones.
- Playwright 1.66.0 launched the new Linux headless shell and drove a page outside Bazel. Release notes for 1.64 to
  1.66 read: the changes touch aria snapshots, inert elements, hidden iframes, cookie paths and async
  `locator.waitForFunction`; the repository's specs use only synchronous `page.waitForFunction`. The browser suites
  and every `ui_check()` run in CI.

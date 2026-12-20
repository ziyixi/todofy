Branch: deps/npm-majors-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dependencies

## Done

- Upgraded 7 npm major dependencies in `pnpm-workspace.yaml` and `pnpm-lock.yaml`:
  - `@anthropic-ai/sdk`: `0.137.0` → `1.22.0`
  - `@cloudflare/puppeteer`: `1.4.0` → `2.0.1`
  - `@testing-library/jest-dom`: `7.0.1` → `8.0.0`
  - `d3-shape`: `1.3.7` → `3.2.1` and `@types/d3-shape`: `1.3.12` → `3.2.0`
  - `globals`: `16.5.0` → `17.15.0`
  - `jsdom`: `29.1.1` → `31.3.0`
  - `react-router`: `7.18.8` → `8.5.5`
- Adapted `model-router/worker/src/providers/claude.ts` to use `MessageCreateParamsNonStreaming` for non-streaming batch request bodies and updated Claude synthetic test servers to check `Authorization: Bearer <key>` (which `@anthropic-ai/sdk` v1 uses for `apiKeyAuth`).
- Updated `watch/worker/src/browser.ts` to `page.setUserAgent({ userAgent: USER_AGENT })` and added `'node:fs'`, `'node:path'` to the `watch/worker` Miniflare esbuild test harness externals (`nodejs_compat` already enabled in `watch/wrangler.toml`).

## Verification

- Local Bazel: `//model-router:check`, `//watch:check`, `//mail-hero/web:check`, `//todofy/web:check`, `//mailsort/web:check`, `//dashboard/web:check`, `//tasks/web:check`, `//packages/ui-kit:check`, `//packages/planning-ui:check`, private web unit/lint/typecheck tests, `//tools/handoff:all`.

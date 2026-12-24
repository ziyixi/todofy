import { defineConfig } from '@playwright/test';

// How a page opens (open.spec.mjs); each app's open_check target (tools/bazel/browser/defs.bzl) gives it the bundle.
export default defineConfig({
  testDir: '.',
  testMatch: 'open.spec.mjs',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  use: { headless: true, timezoneId: 'America/Los_Angeles', locale: 'zh-CN', viewport: { width: 1200, height: 500 } },
  reporter: 'line',
});

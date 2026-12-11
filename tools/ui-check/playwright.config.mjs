import { defineConfig } from '@playwright/test';

// The shared web UI check (ui.spec.mjs); each app's ui_check target (defs.bzl) gives it the bundle and the config.
export default defineConfig({
  testDir: '.',
  testMatch: 'ui.spec.mjs',
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 10_000 },
  // A service worker's script is fetched outside the page's routes, so it would reach for a host that does not exist:
  // the check is of the pages, and the app's own browser tests cover its worker.
  use: { headless: true, timezoneId: 'America/Los_Angeles', locale: 'zh-CN', serviceWorkers: 'block' },
  reporter: 'line',
});

import { defineConfig } from '@playwright/test';

// The kit on the built site (kit.spec.mjs), which the spec serves itself.
export default defineConfig({
  testDir: '.',
  testMatch: 'kit.spec.mjs',
  workers: 2,
  timeout: 60_000,
  use: {
    headless: true,
    locale: 'zh-CN',
    serviceWorkers: 'block',
    viewport: { width: 1440, height: 900 },
    contextOptions: { reducedMotion: 'reduce' },
  },
  reporter: 'line',
});

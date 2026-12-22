import { defineConfig } from '@playwright/test';

// The page program in a real browser: the viewport and the kind of world the Worker's own renderer gives it.
export default defineConfig({
  testDir: '.',
  testMatch: 'page.spec.mjs',
  fullyParallel: true,
  workers: 4,
  timeout: 60_000,
  use: { headless: true, viewport: { width: 1280, height: 960 }, serviceWorkers: 'block' },
  reporter: 'line',
});

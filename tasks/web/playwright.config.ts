import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './test/browser',
  workers: 1,
  timeout: 30_000,
  // Reduced motion turns every CSS animation and transition off (styles.css, ui-tokens), so no test reads a box or
  // clicks while something still grows or slides in. Base UI still places a popup after it shows: read its box with
  // settledBox (test/browser/kit.ts).
  use: { baseURL: 'http://127.0.0.1:8798', headless: true, timezoneId: 'UTC', reducedMotion: 'reduce' },
  webServer: {
    command: 'node ../worker/test/runtime/dev-server.ts',
    // Miniflare can issue CSRF tokens before the harness finishes applying D1 migrations.
    wait: { stdout: /Tasks synthetic local D1 ready at/u },
    timeout: 60_000,
  },
  reporter: 'line',
});

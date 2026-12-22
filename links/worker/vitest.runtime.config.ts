import { defineConfig } from 'vitest/config';

// workerd suite (../docs/design.md §9): each file bundles src/index.ts with esbuild and runs it in Miniflare with a
// real D1 database (../migrations applied), a fake ASSETS binding and an outbound handler that serves a synthetic
// Access issuer's keys. No network. Starting workerd takes a few seconds, about one core at a time, so three files run at
// once; the files of one process share its bundle (isolate: false).
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    isolate: false,
    maxWorkers: 3,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

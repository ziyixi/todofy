import { defineConfig } from 'vitest/config';

// workerd suite (../docs/design.md §10): each file bundles src/index.ts with esbuild and runs it in Miniflare with a
// real SQLite WatchState, a fake ASSETS binding and an outbound service that answers from synthetic sites
// (test/fake-sites.ts) and a synthetic Access issuer's keys. No network. Most of a file is starting workerd and
// waiting for alarms, so two files run at a time.
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    maxWorkers: 2,
    // Files share each worker process, so esbuild, Miniflare and the Worker's bundle load once per process.
    isolate: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});

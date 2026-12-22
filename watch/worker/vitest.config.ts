import { defineConfig } from 'vitest/config';

// Unit tests run in Node: the pure modules (normalization and masks, the diff, triggers, robots.txt, scheduling, the
// URL policy, JSONPath, feeds, structured data, markdown, numbers, charsets, the health gate, snapshots, settings and
// the fetch with a stub). HTMLRewriter, WatchState and the API run in the workerd suite: vitest.runtime.config.ts.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/runtime/**', 'node_modules/**'],
    // The files share each worker process, so src/ loads once per process and not once per file.
    isolate: false,
    restoreMocks: true,
    unstubGlobals: true,
  },
});

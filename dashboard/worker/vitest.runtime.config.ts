import { defineConfig } from 'vitest/config';

// workerd suite: the files bundle src/index.ts with esbuild and run it in Miniflare next to a stub Worker that exports
// every bound app's `Ops` entrypoint (docs/design.md §9). A test spends its time starting workerd, about one core at a
// time, so three files run at once, with generous timeouts; the files of one process share its bundle (isolate: false).
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    isolate: false,
    maxWorkers: 3,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

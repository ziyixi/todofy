import { defineConfig } from 'vitest/config';

// Each file bundles src/index.ts with esbuild and runs it in Miniflare with a real D1 database (../migrations applied),
// private R2 buckets, SQLite Durable Objects and fake providers. No network. Starting workerd takes a few seconds, so
// files run one at a time.
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

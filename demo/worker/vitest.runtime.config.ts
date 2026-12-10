import { defineConfig } from 'vitest/config';

// The workerd suite (test/runtime), once the app has one: starting workerd takes a few seconds, so files run one at a
// time with generous timeouts.
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

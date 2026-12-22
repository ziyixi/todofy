import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The runtime files start workerd for each case, which can pass Vitest's 5 s and 10 s defaults on a busy runner.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    restoreMocks: true,
    unstubGlobals: true,
    // Real signatures, hashes and gzip can pass Vitest's 5 s default on a busy runner.
    testTimeout: 30_000,
  },
});

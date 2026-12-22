import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The files share each worker process, so src/ loads once per process and not once per file.
  test: {
    include: ['test/*.test.ts'],
    isolate: false,
    restoreMocks: true,
    unstubGlobals: true,
    // Real signatures, hashes and gzip can pass Vitest's 5 s default on a busy runner.
    testTimeout: 30_000,
  },
});

import { defineConfig } from 'vitest/config';

// Unit tests run in Node with fake bindings; the workerd suite (test/runtime) has its own vitest.runtime.config.ts.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/runtime/**', 'node_modules/**'],
    restoreMocks: true,
    unstubGlobals: true,
  },
});

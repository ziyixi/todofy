import { defineConfig } from 'vitest/config';

// Unit tests run in Node. The tests in workerd have their own config: vitest.runtime.config.ts.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], exclude: ['test/runtime/**', 'node_modules/**'], environment: 'node' },
});

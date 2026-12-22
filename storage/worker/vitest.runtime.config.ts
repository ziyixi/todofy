import { defineConfig } from 'vitest/config';

// Most of a file is starting workerd and waiting for the store's Alarm, so two files run at a time.
export default defineConfig({
  test: { include: ['test/runtime/*.test.ts'], maxWorkers: 2, testTimeout: 120_000, hookTimeout: 120_000 },
});

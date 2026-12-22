import { defineConfig } from 'vitest/config';

// The workerd suite runs the bundled Worker with synthetic Access keys served by an outbound handler. It never
// connects to Newsletter, the host or a production Cloudflare account. Starting workerd takes a few seconds, so the
// files run side by side with generous timeouts and those of one process share its bundle (isolate: false).
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    isolate: false,
    maxWorkers: 3,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

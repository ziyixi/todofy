import { defineConfig } from 'vitest/config';

// The workerd suite runs real SQLite FleetState storage with synthetic metadata and authentication.
// It never connects to the host, models, personal mail or a production Cloudflare account.
// Starting workerd takes a few seconds, so the files run side by side with generous timeouts and those of one process
// share its bundle (isolate: false).
export default defineConfig({
  test: {
    include: ['test/runtime/**/*.test.ts'],
    isolate: false,
    maxWorkers: 3,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

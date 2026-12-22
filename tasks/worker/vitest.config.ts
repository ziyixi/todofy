import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: { alias: { 'cloudflare:workers': '/test/cloudflare-workers.ts' } },
  // Files stay isolated: schedule.test.ts replaces modules of src/, which a shared process may have loaded already.
  test: { include: ['test/*.test.ts'] },
});

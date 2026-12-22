import { defineConfig } from 'vitest/config';

// The unit tests run in Node with fake ASSETS and COORDINATOR bindings; ../../faults and ../../tests/runtime run the real
// gateway and core together in workerd. `cloudflare:workers` exists only there, so Node gets a stand-in (a leading "/" is
// the project root).
export default defineConfig({
  resolve: { alias: { 'cloudflare:workers': '/test/cloudflare-workers.ts' } },
  test: { include: ['test/*.test.ts'], setupFiles: ['test/setup.ts'], restoreMocks: true, unstubGlobals: true },
});

import { defineConfig } from 'vitest/config';
// The files share each worker process, so src/ loads once per process and not once per file.
export default defineConfig({
  test: { include: ['test/*.test.ts'], isolate: false, restoreMocks: true, unstubGlobals: true },
});

import { defineConfig } from 'vitest/config';

// Node tests of what the relay reads and sends; ../faults runs the built Worker.
export default defineConfig({
  test: { include: ['test/*.test.ts'], restoreMocks: true, unstubGlobals: true },
});

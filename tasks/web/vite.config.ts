import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { offlineShell } from '@ziyixi/offline-shell/vite';

// The code tree a release builds, which its Worker also answers as BUILD_TREE (src/outdated.ts): the same input
// as deploy/deploy-vars.mjs. A stamped Bazel build sets it from --embed_label instead (tools/bazel/js.bzl).
// Empty in development; fixed in unit tests.
const build = process.env.VITEST ? 'unit-test-build' : process.env.BUILD_SOURCE_TREE || '';

export default defineConfig({
  // The page opens from the device; its worker also shows the reminders.
  plugins: [react(), offlineShell({ waits: false, more: 'push-worker.js' })],
  define: { 'import.meta.env.VITE_BUILD_SHA': JSON.stringify(build) },
  resolve: {
    dedupe: [
      'react',
      'react-dom',
      'lucide-react',
      '@dnd-kit/react',
      '@dnd-kit/dom',
      '@dnd-kit/abstract',
      '@dnd-kit/state',
      '@dnd-kit/geometry',
      '@dnd-kit/collision',
    ],
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8798' } },
  test: {
    setupFiles: ['./test/setup.ts'],
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});

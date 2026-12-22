/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell).
  plugins: [react(), offlineShell({ waits: false })],
  // @ziyixi/ui-kit and @ziyixi/query-kit are linked from the workspace with React and TanStack Query as peers: one
  // copy of each, the app's own (a second TanStack Query would hold a second QueryClient context).
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  build: { outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0, sourcemap: false },
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8798', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8798' } },
    },
  },
  test: { environment: 'jsdom', globals: true, setupFiles: ['./src/test/setup.ts'], css: false, restoreMocks: true },
});

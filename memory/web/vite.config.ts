/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell).
  plugins: [react(), offlineShell({ waits: false })],
  // One React for the page and the shared packages' components.
  resolve: { dedupe: ['react', 'react-dom'] },
  // Vite's default dist/ is what the Worker "memory" serves as static assets (../wrangler.toml [assets]). Its CSP allows
  // only same-origin scripts, so nothing may be inlined as a data: module.
  build: { assetsInlineLimit: 0 },
  server: {
    // Local owner API stays on a loopback origin; production JWT cannot be bypassed remotely.
    proxy: {
      '/api': { target: 'http://127.0.0.1:8804', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8804' } },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/setup.ts'],
    restoreMocks: true,
  },
});

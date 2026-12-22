/// <reference types="vitest/config" />
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  // Served by the Worker "storage" (../wrangler.toml [assets]): the page at / and its hashed files at /assets/.
  base: '/',
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell).
  plugins: [offlineShell({ waits: false })],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    // Local loop: `npm run dev` in ../worker (wrangler dev on http://127.0.0.1:8798 with DEV_AUTH_BYPASS); Vite proxies the
    // API with that origin, which the Worker's same-origin CSRF check asks for.
    proxy: {
      '/api': { target: 'http://127.0.0.1:8798', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8798' } },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    restoreMocks: true,
  },
});

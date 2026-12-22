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
  build: {
    // Served by the Worker "home" as static assets (../wrangler.toml [assets]).
    outDir: 'dist',
    emptyOutDir: true,
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    assetsInlineLimit: 0,
    sourcemap: false,
    // One chunk of about 510 KiB since the typed client (dashboard.ui.v1); the build prints its gzip size
    // and holds it to the guard every UI shares, so Vite's generic 500 kB warning would only add noise to every log.
    chunkSizeWarningLimit: 640,
  },
  server: {
    // Local loop: `npm run dev` in ../worker (wrangler dev on http://127.0.0.1:8787 with DEV_AUTH_BYPASS
    // from ../.dev.vars); Vite proxies the API. That script pins every request URL to http://127.0.0.1:8787
    // (--local-upstream: ../wrangler.toml's production route would otherwise become the URL), so the
    // proxied Origin is that origin too, or the Worker's same-origin CSRF check refuses mutations.
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8787' } },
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

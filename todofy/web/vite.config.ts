/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell). /task/<id> is the
  // Worker's: it leads to the task in Tasks.
  plugins: [react(), offlineShell({ waits: false, network: ['/task'] })],
  // @ziyixi/ui-kit and @ziyixi/query-kit are linked from the workspace with React and TanStack Query as peers: one
  // copy of each, the app's own (a second TanStack Query would hold a second QueryClient context).
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    // Local loop: `npx --no-install wrangler dev ... --local-upstream localhost:8787` with DEV_AUTH_BYPASS
    // (docs/dev-notes.md §1); Vite proxies the API to it. wrangler dev pins every request URL to that owner
    // origin, so the proxied Origin is that origin too, or the gateway's CSRF Origin check refuses mutations.
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
        headers: { origin: 'http://localhost:8787' },
      },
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

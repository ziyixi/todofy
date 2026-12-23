/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

const { vars } = parse(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')) as {
  vars: Record<'HOME_URL' | 'NEWSLETTER_URL', string>;
};

export default defineConfig({
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell).
  plugins: [react(), offlineShell({ waits: false })],
  // @ziyixi/ui-kit and @ziyixi/query-kit are linked from the workspace with React and TanStack Query as peers: one
  // copy of each, the app's own (a second TanStack Query would hold a second QueryClient context).
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  // Public navigation (Home, the Newsletter console), declared in ../wrangler.toml, never written in UI source.
  define: {
    'import.meta.env.VITE_HOME_URL': JSON.stringify(vars.HOME_URL),
    'import.meta.env.VITE_NEWSLETTER_URL': JSON.stringify(vars.NEWSLETTER_URL),
  },
  build: {
    // Served by the Worker "fleet" as static assets (../wrangler.toml [assets]).
    outDir: 'dist',
    emptyOutDir: true,
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    // Local owner API stays on a loopback origin; production JWT cannot be bypassed remotely.
    proxy: {
      '/api': { target: 'http://127.0.0.1:8791', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8791' } },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/setup.ts'],
    css: false,
    restoreMocks: true,
  },
});

/// <reference types="vitest/config" />
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

// `npm run dev` in ../worker: wrangler dev with DEV_AUTH_BYPASS. The Worker's same-origin check wants its own origin.
const worker = { target: 'http://127.0.0.1:8801', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8801' } };

export default defineConfig({
  // Served by the Worker "books" (../wrangler.toml [assets]): the page at / and its hashed files at /assets/.
  base: '/',
  // Reading needs no network: the page starts from this device, and /files/ from the books kept there (src/kept.ts).
  plugins: [offlineShell({ pageKeeps: ['/files/'], network: ['/originals'] })],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: { proxy: { '/api': worker, '/upload': worker, '/files': worker, '/originals': worker } },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    restoreMocks: true,
  },
});

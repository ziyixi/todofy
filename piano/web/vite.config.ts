/// <reference types="vitest/config" />
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

// `npm run dev` in ../worker: wrangler dev with DEV_AUTH_BYPASS. The Worker's same-origin check wants its own origin.
const worker = { target: 'http://127.0.0.1:8802', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8802' } };

export default defineConfig({
  // Served by the Worker "piano" (../wrangler.toml [assets]): the page at / and its hashed files at /assets/.
  base: '/',
  // Practising needs no network: the page and its files are kept on the iPad (src/offline.ts). What pdf.js reads only for
  // some scores (scanned pages, fonts a PDF leaves out) is kept too, apart from the versions of the page.
  plugins: [
    offlineShell({
      copies: [
        {
          package: 'pdfjs-dist',
          to: 'pdf',
          env: 'VITE_PDF_FILES',
          directories: { wasm: 'wasm', cmaps: 'cmaps', fonts: 'standard_fonts' },
          // For a PDF's own scripts, which are never run, and for browsers without WebAssembly.
          leaveOut: [/^wasm\/.*quickjs/i, /_nowasm_fallback\.js$/],
        },
      ],
    }),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2023',
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  worker: { format: 'es' },
  server: { proxy: { '/api': worker, '/upload': worker, '/files': worker } },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    restoreMocks: true,
  },
});

import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell).
  plugins: [react(), offlineShell({ waits: false })],
  // @ziyixi/ui-kit is linked from the workspace with React as a peer: one copy of React, the app's own.
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    proxy: {
      // `npm --prefix ../worker run dev` pins every request URL to http://127.0.0.1:8787
      // (--local-upstream: ../wrangler.toml's production route would otherwise become the URL), so the
      // proxied Origin is that origin too, or the Worker's same-origin CSRF check refuses mutations.
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true, headers: { origin: 'http://127.0.0.1:8787' } },
    },
  },
});

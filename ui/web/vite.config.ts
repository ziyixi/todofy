/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { offlineShell } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell).
  plugins: [react(), offlineShell({ waits: false })],
  // @ziyixi/ui-kit is linked from the workspace with React as a peer: one copy of React, the site's own.
  resolve: { dedupe: ['react', 'react-dom'] },
  // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
  build: { assetsInlineLimit: 0 },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Styles are not applied in tests, but the token stylesheet is read as text (tokens.ts imports it with ?raw).
    css: { include: [/ui-tokens\/src\/tokens\.css/] },
    restoreMocks: true,
  },
});

/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { offlineShell, ownerPage } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  ...ownerPage(8803),
  // The page opens from the device, and a new release shows at the next open (packages/offline-shell). The addresses
  // programs call are the Worker's, in a browser too.
  plugins: [react(), offlineShell({ waits: false, network: ['/call', '/directory', '/mcp', '/openapi'] })],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/setup.ts'],
    restoreMocks: true,
  },
});

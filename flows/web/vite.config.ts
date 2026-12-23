/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { offlineShell, ownerPage } from '@ziyixi/offline-shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  ...ownerPage(8805),
  plugins: [react(), offlineShell({ waits: false })],
  test: { environment: 'jsdom', globals: true, setupFiles: ['./src/setup.ts'], restoreMocks: true },
});

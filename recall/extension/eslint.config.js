import { worker } from '../../tools/config/eslint.mjs';

// Strict type-checked rules, like the Workers; the build and install scripts and their .mjs tests are plain Node ESM.
export default worker(import.meta.dirname, {
  // A browser runs the extension's service worker: no request context ends, so its queues may live in the module.
  rules: { 'house/no-shared-promise': 'off' },
});

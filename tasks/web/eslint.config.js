import { globals, tseslint, web } from '../../tools/config/eslint.mjs';

export default web(import.meta.dirname, {
  // The service worker's part is plain JavaScript outside the TypeScript project.
  files: ['push-worker.js'],
  extends: [tseslint.configs.disableTypeChecked],
  languageOptions: { globals: globals.serviceworker },
});

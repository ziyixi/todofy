import { globals, tseslint, web } from '../../tools/config/eslint.mjs';

export default web(import.meta.dirname, {
  // The service worker is plain JavaScript outside the TypeScript project.
  files: ['public/sw.js'],
  extends: [tseslint.configs.disableTypeChecked],
  languageOptions: { globals: globals.serviceworker },
});

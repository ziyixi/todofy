import { worker } from '../../tools/config/eslint.mjs';

export default worker(import.meta.dirname, {
  files: ['test/runtime/*.ts'],
  rules: { '@typescript-eslint/no-unnecessary-type-assertion': 'off' },
});

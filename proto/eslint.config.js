import { worker } from '../tools/config/eslint.mjs';

export default worker(import.meta.dirname, {
  // This rule does not finish on wire-json.ts (it re-derives protobuf-es's generic message types at each assertion).
  files: ['ts/wire-json.ts'],
  rules: { '@typescript-eslint/no-unnecessary-type-assertion': 'off' },
});

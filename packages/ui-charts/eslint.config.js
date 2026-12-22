import { web } from '../../tools/config/eslint.mjs';

export default web(import.meta.dirname, {
  // The type check compiles src and test; the Vitest configuration gets a default project.
  languageOptions: { parserOptions: { projectService: { allowDefaultProject: ['vitest.config.ts'] } } },
});

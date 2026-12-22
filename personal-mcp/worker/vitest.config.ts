import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      name: 'skill-text',
      transform(code, id) {
        return id.endsWith('/SKILL.md') ? { code: `export default ${JSON.stringify(code)};`, map: null } : undefined;
      },
    },
  ],
  test: { include: ['test/*.test.ts'], restoreMocks: true, unstubGlobals: true },
});

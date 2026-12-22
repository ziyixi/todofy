import { readFile } from 'node:fs/promises';
import { defineConfig } from 'vitest/config';

// The shared stylesheets ui.ts inlines arrive as text, as Wrangler bundles them. The module id ends in `.text.js`, not
// `.css`, so Vite's own CSS handling leaves it alone.
const CSS_TEXT = '\0storage-css-text:';
const SUFFIX = '.text.js';
export default defineConfig({
  plugins: [
    {
      name: 'storage-css-text',
      enforce: 'pre',
      async resolveId(source, importer) {
        if (!source.endsWith('.css') || importer === undefined) return null;
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        return resolved === null ? null : CSS_TEXT + resolved.id + SUFFIX;
      },
      async load(id) {
        if (!id.startsWith(CSS_TEXT)) return null;
        return `export default ${JSON.stringify(await readFile(id.slice(CSS_TEXT.length, -SUFFIX.length), 'utf8'))};`;
      },
    },
  ],
  test: {
    include: ['test/*.test.ts'],
    // The files share each worker process, so src/ loads once per process and not once per file.
    isolate: false,
    restoreMocks: true,
    unstubGlobals: true,
    // Real signatures, hashes and gzip can pass Vitest's 5 s default on a busy runner.
    testTimeout: 30_000,
  },
});

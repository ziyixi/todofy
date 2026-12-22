// Bundles the program Watch runs inside a rendered page into one script, which the Worker imports as text:
// `node page/build.mjs <outfile>`, from watch/worker. Bazel runs it for `:page` (BUILD.bazel).
import { build } from 'esbuild';

const [outfile, ...extra] = process.argv.slice(2);
if (!outfile || extra.length) throw new Error('usage: build.mjs <outfile>');
await build({
  entryPoints: ['page/index.ts'],
  outfile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2023',
  minify: true,
  legalComments: 'inline',
  logLevel: 'warning',
});

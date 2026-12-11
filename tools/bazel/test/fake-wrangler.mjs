// A stand-in for `wrangler deploy --dry-run --outdir <dir>` (worker_archive_test.py): the bundle, a module that
// happens to be named README.md, and the README.md dated at build time that Wrangler writes into every outdir.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const outdir = process.argv[process.argv.indexOf('--outdir') + 1];
mkdirSync(join(outdir, 'notes'), { recursive: true });
writeFileSync(join(outdir, 'index.js'), 'export default {}\n');
writeFileSync(join(outdir, 'notes', 'README.md'), 'A text module the Worker imports.\n');
writeFileSync(
  join(outdir, 'README.md'),
  `This folder contains the built output assets for the worker "fixture" generated at ${new Date().toISOString()}.`,
);

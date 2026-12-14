#!/usr/bin/env node
// Todofy's Worker bundles against the guard every Worker shares (tools/bundle-size/bundle-size.mjs):
// every module `wrangler deploy --dry-run --outdir <dir>` wrote. The log prints its size.
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

if (isMain(import.meta.url)) {
  process.exitCode = checkWorkerBundle(process.argv[3] ?? "Todofy's gateway", process.argv[2]);
}

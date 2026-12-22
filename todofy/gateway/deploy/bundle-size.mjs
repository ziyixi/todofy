#!/usr/bin/env node
// The gateway's Worker bundle against the guard every Worker shares (tools/bundle-size/bundle-size.mjs): every module
// `wrangler deploy --dry-run --outdir <dir>` wrote. The log prints its size.
import { checkWorkerBundle, isMain } from '../../../tools/bundle-size/bundle-size.mjs';

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('todofy', process.argv[2]);

#!/usr/bin/env node
// Mail Hero's Worker bundle against the guard every Worker shares (tools/bundle-size/bundle-size.mjs):
// every module `wrangler deploy --dry-run --outdir <dir>` wrote. The log prints its size.
//
//   node ../deploy/bundle-size.mjs "$RUNNER_TEMP/mail-hero-bundle"     (from cloudflare/, after the dry run's --outdir)
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('Mail Hero', process.argv[2]);

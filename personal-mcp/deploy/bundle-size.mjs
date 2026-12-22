#!/usr/bin/env node
// Personal MCP's Worker bundle against the guard every Worker shares (tools/bundle-size/bundle-size.mjs):
// every module `wrangler deploy --dry-run --outdir <dir>` wrote. The log prints its size.
//
//   node ../deploy/bundle-size.mjs "$RUNNER_TEMP/personal-mcp-bundle"     (from worker/, after the dry run's --outdir)
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('Personal MCP', process.argv[2]);

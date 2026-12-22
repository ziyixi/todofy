/**
 * How a Worker is started, from its wrangler.toml, read by wrangler itself: its bindings, dates and flags as Miniflare
 * takes them. `worker_service` (defs.bzl) runs this once per change of the file, so a test need not load wrangler.
 *
 *   worker-options.mjs <wrangler.toml> <out.json>
 */
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const { unstable_getMiniflareWorkerOptions: workerOptions } = createRequire(
  new URL('../bazel/js-deps/package.json', import.meta.url),
)('wrangler');
const [config, out] = process.argv.slice(2).map((path) => resolve(process.env.JS_BINARY__EXECROOT, path));
// Read alone in an empty directory: nothing beside it may change the result.
const root = mkdtempSync(join(tmpdir(), 'worker-options-'));
const alone = join(root, 'wrangler.toml');
copyFileSync(config, alone);
const { workerOptions: options, define } = workerOptions(alone);
rmSync(root, { recursive: true });

const { bindings, compatibilityDate, compatibilityFlags, assets } = options;
const { d1Databases, durableObjects, kvNamespaces, r2Buckets, ratelimits, serviceBindings } = options;
const known = { bindings, d1Databases, durableObjects, kvNamespaces, r2Buckets, ratelimits, serviceBindings };
const directory = assets === undefined ? undefined : relative(root, assets.directory);
const result = {
  compatibilityDate,
  compatibilityFlags,
  ...known,
  define,
  ...(assets && { assets: { ...assets, directory } }),
};
writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);

// Bundle sizes against the one guard every app shares (tools/bundle-size/test). Build tooling only: no Worker bundles it.
//
//   node tools/bundle-size/bundle-size.mjs <outdir of wrangler deploy --dry-run> <app>
//
// - A Worker: JavaScript, Wasm and .txt prompt modules from `wrangler deploy --dry-run --outdir <dir>` (source maps are not
//   uploaded as code), against WORKER_GUARD_RAW_BYTES uncompressed. Static assets do not count: Workers Static Assets
//   serves them.
// - A UI: every .js file of the built assets directory, gzip-compressed (what a browser downloads on the first visit
//   when the page loads every chunk), against UI_GUARD_GZIP_BYTES.
//
// There are no per-app budgets (owner, 2026-12-12): a ratchet a little above each app's size protected nothing the
// platform needs and stopped ordinary refactors. The guards sit far above every app and only catch an accident, such as
// a whole library bundled by mistake; the logs still print each size, so growth stays visible.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

/** The Workers script size limit on every plan since 2026-09: 64 MiB uncompressed (the gzip size no longer counts). */
export const WORKER_LIMIT_RAW_BYTES = 64 * 1024 * 1024;

/** The guard every Worker shares: a quarter of the limit, which also keeps a cold start far from its 1 s limit. */
export const WORKER_GUARD_RAW_BYTES = 16 * 1024 * 1024;

/** The guard every UI shares: a first visit's JavaScript, gzip, that only a library bundled by mistake would reach. */
export const UI_GUARD_GZIP_BYTES = 2 * 1024 * 1024;

/** The gzip size of some bytes, at the level the measurements use. */
function gzipSize(bytes) {
  return gzipSync(bytes, { level: 9 }).length;
}

/** Raw and gzip bytes of every module wrangler bundled into `dir` (recursively; source maps excluded), with names. */
export function workerBundleSize(dir) {
  let raw = 0;
  let gzip = 0;
  const files = [];
  const walk = (path) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(m?js|wasm|txt)$/.test(name)) {
        const bytes = readFileSync(full);
        raw += bytes.length;
        gzip += gzipSize(bytes);
        files.push(name);
      }
    }
  };
  walk(dir);
  return { raw, gzip, files };
}

/** Raw and gzip bytes of every .js file directly in a UI's built assets directory, with names. */
export function assetsJsSize(dir) {
  let raw = 0;
  let gzip = 0;
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.js')) continue;
    const bytes = readFileSync(join(dir, name));
    raw += bytes.length;
    gzip += gzipSize(bytes);
    files.push(name);
  }
  return { raw, gzip, files };
}

/** `bytes` as KiB with one decimal. */
export function kib(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/** The verdict on a measured Worker bundle: null when it fits, else why not. */
export function workerProblem({ raw, files }) {
  if (files.length === 0) return 'no bundled module';
  if (raw > WORKER_GUARD_RAW_BYTES)
    return `${kib(raw)} uncompressed, over the guard of ${kib(WORKER_GUARD_RAW_BYTES)} every Worker shares (look for a library bundled by mistake)`;
  return null;
}

/** The verdict on a UI's measured JavaScript: null when it fits, else why not. */
export function uiProblem({ gzip, files }) {
  if (files.length === 0) return 'no JavaScript in the built assets';
  if (gzip > UI_GUARD_GZIP_BYTES)
    return `${kib(gzip)} gzip, over the guard of ${kib(UI_GUARD_GZIP_BYTES)} every UI shares (look for a library bundled by mistake)`;
  return null;
}

/** Raw and gzip bytes of every .js file directly in a UI's assets directory (an app's js-budget.mjs re-exports it). */
export const jsSize = assetsJsSize;

/** null when a UI's JavaScript fits the shared guard, else the problem. */
export function jsBudgetProblem(size) {
  const problem = uiProblem(size);
  return problem === null ? null : `the UI's JavaScript is ${problem}`;
}

/**
 * Measures the dry run's output directory `dir` of the Worker of `app` and prints the result: 0 when it fits the shared
 * guard, 1 when it does not, 2 without a directory (usage).
 */
export function checkWorkerBundle(app, dir) {
  if (!dir) {
    console.error('Usage: bundle-size.mjs <outdir of wrangler deploy --dry-run> <app>');
    return 2;
  }
  const size = workerBundleSize(dir);
  console.log(
    `${app}'s Worker bundle: ${size.files.length} module(s), ${kib(size.raw)} raw, ${kib(size.gzip)} gzip ` +
      `(guard ${kib(WORKER_GUARD_RAW_BYTES)} raw).`,
  );
  const problem = workerProblem(size);
  if (problem === null) return 0;
  console.error(`${app}'s Worker bundle is ${problem}.`);
  return 1;
}

/** Whether the module at `url` (an importer's import.meta.url) is the script Node was started with. */
export function isMain(url) {
  return Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === url;
}

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle(process.argv[3], process.argv[2]);

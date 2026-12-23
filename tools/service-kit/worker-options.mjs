/**
 * How a Worker is started, from its wrangler.toml, read by wrangler itself: its bindings, dates and flags as Miniflare
 * takes them, and under `selfHosted` as workerd takes them when it serves the Worker without Cloudflare.
 * `worker_service` (defs.bzl) runs this once per change of the file, so a test need not load wrangler.
 *
 *   worker-options.mjs <wrangler.toml> <out.json>
 */
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const { unstable_getMiniflareWorkerOptions: workerOptions, unstable_readConfig: readConfig } = createRequire(
  new URL('../bazel/js-deps/package.json', import.meta.url),
)('wrangler');
/** What `workerd serve` runs itself (its help), but the crons: a test fires those. */
const SELF_HOSTED = [
  'assets',
  'compatibility_date',
  'compatibility_flags',
  'd1_databases',
  'durable_objects',
  'kv_namespaces',
  'migrations',
  'name',
  'r2_buckets',
  'ratelimits',
  'vars',
];
const [config, out] = process.argv.slice(2).map((path) => resolve(process.env.JS_BINARY__EXECROOT, path));
// Read alone in an empty directory: nothing beside it may change the result.
const root = mkdtempSync(join(tmpdir(), 'worker-options-'));
const alone = join(root, 'wrangler.toml');
copyFileSync(config, alone);
const { workerOptions: options, define } = workerOptions(alone);
const declared = readConfig({ config: alone }, { hideWarnings: true });
const { migrations } = declared;
const selfHosted = Object.entries(declared).filter(([name]) => SELF_HOSTED.includes(name));
rmSync(root, { recursive: true });

const { bindings, compatibilityDate, compatibilityFlags, assets } = options;
const { d1Databases, kvNamespaces, r2Buckets, ratelimits, serviceBindings } = options;

/** The Durable Object classes this Worker has after its migrations. */
const classes = new Map();
for (const migration of migrations) {
  for (const name of migration.new_classes ?? []) classes.set(name, { useSQLite: false });
  for (const name of migration.new_sqlite_classes ?? []) classes.set(name, { useSQLite: true });
  for (const { from, to } of migration.renamed_classes ?? []) {
    classes.set(to, classes.get(from));
    classes.delete(from);
  }
  for (const name of migration.deleted_classes ?? []) classes.delete(name);
}
const durableObjects = { ...options.durableObjects };
for (const { className } of Object.values(durableObjects)) classes.delete(className);
// Only another Worker binds these (its `script_name`): here they go by the name of their class.
for (const [className, storage] of classes) durableObjects[className] = { className, ...storage };

const known = { bindings, d1Databases, durableObjects, kvNamespaces, r2Buckets, ratelimits, serviceBindings };
const directory = assets === undefined ? undefined : relative(root, assets.directory);
const result = {
  compatibilityDate,
  compatibilityFlags,
  ...known,
  define,
  crons: declared.triggers.crons ?? [],
  ...(assets && { assets: { ...assets, directory } }),
  selfHosted: Object.fromEntries(selfHosted),
};
writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);

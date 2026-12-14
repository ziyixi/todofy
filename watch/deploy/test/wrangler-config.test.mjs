// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "watch" needs, nothing personal or injected, since W2 (the first deploy)
// its one Custom Domain and the Access application's AUD. One SQLite Durable Object, one private evidence bucket and Browser Run; no cron, D1 or KV.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CONFIG, INJECTED } from '../deploy-vars.mjs';

const APP = new URL('../../', import.meta.url);
const require = createRequire(new URL('worker/package.json', APP));
const wrangler = await import(pathToFileURL(require.resolve('wrangler')).href);
const config = JSON.parse(JSON.stringify(wrangler.experimental_readRawConfig({ config: CONFIG }).rawConfig));
const values = readFileSync(CONFIG, 'utf8')
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n');

// Every key the Worker "watch" uses; a new one must be added here on purpose (and checked below).
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'workers_dev',
  'preview_urls',
  'routes',
  'observability',
  'assets',
  'durable_objects',
  'migrations',
  'r2_buckets',
  'browser',
  'services',
  'vars',
];

test('the top level is the production Worker: known keys only, no cron, no workers.dev or preview URL, one Custom Domain', () => {
  assert.deepEqual(Object.keys(config).sort(), [...KEYS].sort());
  assert.equal(config.name, 'watch');
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.triggers, undefined);
  // The whole host, behind the Access application "watch"; wrangler applies the list as the complete set.
  assert.deepEqual(config.routes, [{ pattern: 'watch.ziyixi.science', custom_domain: true }]);
  assert.equal(config.route, undefined);
  assert.match(config.account_id, /^[a-f0-9]{32}$/);
});

test('no request URL reaches a log: invocation logs and traces are off', () => {
  assert.deepEqual(config.observability, {
    enabled: true,
    logs: { enabled: true, invocation_logs: false },
    traces: { enabled: false },
  });
});

test('every request reaches the Worker first (Access, private headers), and /new falls back to the page', () => {
  assert.equal(config.main, 'worker/src/index.ts');
  assert.ok(existsSync(new URL(config.main, APP)));
  assert.deepEqual(config.assets, {
    directory: 'web/dist',
    binding: 'ASSETS',
    run_worker_first: true,
    not_found_handling: 'single-page-application',
  });
});

test('one SQLite Durable Object, private evidence and backup R2, and Browser Run; no D1, KV, queue or AI', () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'WATCH', class_name: 'WatchState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['WatchState'] }]);
  assert.deepEqual(config.r2_buckets, [
    { binding: 'EVIDENCE_STORE', bucket_name: 'watch-evidence' },
    { binding: 'BACKUPS', bucket_name: 'watch-backups' },
  ]);
  assert.deepEqual(config.browser, { binding: 'BROWSER' });
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat']);
  for (const key of ['d1_databases', 'kv_namespaces', 'queues', 'ai']) assert.equal(config[key], undefined, key);
});

test("three service bindings: Tasks' TaskInbox for source watch, Storage's BackupObjects, Home's switcher rows", () => {
  // Never TasksApi (reads and changes every task) or Ops; Storage only for the backup's second copy, in watch-copies;
  // Home only for its read-only app switcher rows, written into the page.
  assert.deepEqual(config.services, [
    { binding: 'TASKS', service: 'tasks', entrypoint: 'TaskInbox', props: { source: 'watch' } },
    {
      binding: 'BACKUP_COPIES',
      service: 'storage',
      entrypoint: 'BackupObjects',
      props: { app: 'watch', namespace: 'watch-copies' },
    },
    { binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' },
  ]);
});

test('vars: the public host, the Access issuer and the AUD; nothing injected, secret or for development', () => {
  assert.deepEqual(Object.keys(config.vars).sort(), ['ACCESS_AUDIENCE', 'ACCESS_ISSUER', 'PUBLIC_HOST']);
  assert.equal(config.vars.PUBLIC_HOST, 'watch.ziyixi.science');
  assert.match(config.vars.ACCESS_ISSUER, /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/);
  assert.match(config.vars.ACCESS_AUDIENCE, /^[0-9a-f]{64}$/);
  // W2: the AUD of the Access application "watch" (infra/README.md "Adding an app" step 4), never the placeholder.
  assert.notEqual(
    config.vars.ACCESS_AUDIENCE,
    '0'.repeat(64),
    'fill in the Access AUD of "watch" in watch/wrangler.toml (W2)',
  );
  const names = Object.keys(config.vars);
  for (const { name } of INJECTED) assert.ok(!names.includes(name), name);
  for (const name of names) assert.ok(!name.startsWith('DEV_'), name);
  for (const name of ['ACCESS_OWNER', 'ACCESS_OWNER_ALIASES', 'CSRF_SIGNING_KEY'])
    assert.ok(!names.includes(name), name);
  assert.ok(!values.includes('@'));
  // No hostname but PUBLIC_HOST's in the config's values.
  assert.deepEqual([...new Set(values.match(/[a-z0-9.-]*ziyixi\.science/g))], ['watch.ziyixi.science']);
});

test('the workerd runtime tests run the committed compatibility date', () => {
  const harness = readFileSync(new URL('worker/test/runtime/harness.ts', APP), 'utf8');
  // The harness's Workers run tools/worker-test's shared date unless they name their own.
  const shared = readFileSync(new URL('../tools/worker-test/worker-test.mts', APP), 'utf8').match(
    /COMPATIBILITY_DATE = '([^']+)'/,
  )?.[1];
  const dates = [...harness.matchAll(/compatibilityDate:\s*(?:'([^']+)'|COMPATIBILITY_DATE\b)/g)].map(
    ([, date]) => date ?? shared,
  );
  assert.ok(dates.length >= 1);
  for (const date of dates) assert.equal(date, config.compatibility_date);
});

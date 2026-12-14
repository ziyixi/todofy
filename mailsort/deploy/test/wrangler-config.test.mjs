// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "mailsort" needs, nothing personal or injected, its one Custom Domain, one
// SQLite Durable Object, its private backup bucket, a bundled prompt and its authenticated Model Router binding; no direct
// model connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CONFIG, INJECTED, OWNER_ONLY_SECRETS } from '../deploy-vars.mjs';

const APP = new URL('../../', import.meta.url);
const require = createRequire(new URL('worker/package.json', APP));
const wrangler = await import(pathToFileURL(require.resolve('wrangler')).href);
const read = (path) => JSON.parse(JSON.stringify(wrangler.experimental_readRawConfig({ config: path }).rawConfig));
const config = read(CONFIG);
const values = readFileSync(CONFIG, 'utf8')
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n');

// Every key the Worker "mailsort" uses; a new one must be added here on purpose (and checked below).
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'workers_dev',
  'preview_urls',
  'routes',
  'rules',
  'observability',
  'assets',
  'durable_objects',
  'migrations',
  'r2_buckets',
  'services',
  'vars',
];

test('the top level is the production Worker: known keys only, no cron, no workers.dev or preview URL, one Custom Domain', () => {
  assert.deepEqual(Object.keys(config).sort(), [...KEYS].sort());
  assert.equal(config.name, 'mailsort');
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.triggers, undefined);
  assert.deepEqual(config.routes, [{ pattern: 'sort.ziyixi.science', custom_domain: true }]);
  assert.match(config.account_id, /^[a-f0-9]{32}$/);
});

test('no request URL reaches a log: invocation logs and traces are off', () => {
  assert.deepEqual(config.observability, {
    enabled: true,
    logs: { enabled: true, invocation_logs: false },
    traces: { enabled: false },
  });
});

test('every request reaches the Worker first (Access, private headers)', () => {
  assert.equal(config.main, 'worker/src/index.ts');
  assert.ok(existsSync(new URL(config.main, APP)));
  assert.deepEqual(config.assets, {
    directory: 'web/dist',
    binding: 'ASSETS',
    run_worker_first: true,
    not_found_handling: 'single-page-application',
  });
});

test('one SQLite Durable Object, its backup bucket, bundled prompt, and its Model Router, BackupObjects and switcher bindings', () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'MAILSORT', class_name: 'MailsortState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['MailsortState'] }]);
  assert.deepEqual(config.r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'mailsort-backups' }]);
  assert.equal(config.ai, undefined);
  // Model Router for inference, Storage's create-only BackupObjects for the backup's second copy (mailsort-copies),
  // and Home's read-only app switcher rows, written into the page.
  assert.deepEqual(config.services, [
    { binding: 'MODEL_ROUTER', service: 'model-router', entrypoint: 'Inference', props: { app: 'mailsort' } },
    {
      binding: 'BACKUP_COPIES',
      service: 'storage',
      entrypoint: 'BackupObjects',
      props: { app: 'mailsort', namespace: 'mailsort-copies' },
    },
    { binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' },
  ]);
  assert.deepEqual(config.rules, [{ type: 'Text', globs: ['**/*.txt'], fallthrough: false }]);
  for (const key of ['d1_databases', 'kv_namespaces', 'queues', 'browser']) assert.equal(config[key], undefined, key);
});

test("no secret is declared required: a deploy before the owner's first mint-token run must work, and keeps the grant", () => {
  assert.equal(config.secrets, undefined);
  for (const name of OWNER_ONLY_SECRETS) assert.ok(!values.includes(name), name);
});

test('vars: public host, Access identity and the optional comparison model; no vendor endpoint, injected value or secret', () => {
  const names = Object.keys(config.vars).sort();
  const required = names.filter((name) => name !== 'COMPARISON_MODEL');
  assert.ok(
    ['ACCESS_ISSUER,PUBLIC_HOST', 'ACCESS_AUDIENCE,ACCESS_ISSUER,PUBLIC_HOST'].includes(required.join()),
    names.join(),
  );
  if (config.vars.COMPARISON_MODEL !== undefined) assert.match(config.vars.COMPARISON_MODEL, /^claude-[a-z0-9-]+$/);
  assert.equal(config.vars.PUBLIC_HOST, 'sort.ziyixi.science');
  assert.match(config.vars.ACCESS_ISSUER, /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/);
  if (config.vars.ACCESS_AUDIENCE !== undefined) {
    assert.match(config.vars.ACCESS_AUDIENCE, /^[0-9a-f]{64}$/);
    assert.notEqual(config.vars.ACCESS_AUDIENCE, '0'.repeat(64));
  }
  for (const { name } of INJECTED) assert.ok(!names.includes(name), name);
  for (const name of names) assert.ok(!name.startsWith('DEV_'), name);
  for (const name of ['ACCESS_OWNER', 'ACCESS_OWNER_ALIASES', 'CSRF_SIGNING_KEY', 'MODE'])
    assert.ok(!names.includes(name), name);
  assert.ok(!values.includes('@'));
  assert.deepEqual([...new Set(values.match(/[a-z0-9.-]*ziyixi\.science/g))], [config.vars.PUBLIC_HOST]);
});

test('the development config is the production one without AI, routes and secrets: never deployable', () => {
  const dev = read(fileURLToPath(new URL('wrangler.test.toml', APP)));
  assert.equal(dev.name, 'mailsort');
  assert.equal(dev.ai, undefined);
  assert.equal(dev.services, undefined);
  assert.equal(dev.routes, undefined);
  assert.equal(dev.account_id, undefined);
  assert.deepEqual(dev.durable_objects, config.durable_objects);
  assert.deepEqual(dev.migrations, config.migrations);
  assert.deepEqual(dev.r2_buckets, config.r2_buckets);
  assert.equal(dev.compatibility_date, config.compatibility_date);
  assert.ok(!readFileSync(new URL('wrangler.test.toml', APP), 'utf8').includes('ziyixi.science'));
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

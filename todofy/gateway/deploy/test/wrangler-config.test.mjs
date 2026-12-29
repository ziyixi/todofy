// The committed production config of the gateway, ../../wrangler.toml (Worker "todofy"), read with the pinned wrangler's
// own raw-config reader: the owner's host and every hooks host, the web interface, the core it calls and no store of its
// own, and the test config that repeats its shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { CONFIG, INJECTED } from '../deploy-vars.mjs';
import {
  committedConfig,
  entryCase,
  productionWorkerCase,
} from '../../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, read, config, values } = await committedConfig(import.meta.url, CONFIG);
const core = read(fileURLToPath(new URL('../wrangler.toml', APP)));
const HOST = 'todofy.ziyixi.science';

// Every key the gateway uses; a new one is added here on purpose. No D1 and no R2: the core has both.
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'workers_dev',
  'preview_urls',
  'routes',
  'observability',
  'assets',
  'durable_objects',
  'migrations',
  'analytics_engine_datasets',
  'services',
  'triggers',
  'vars',
];
productionWorkerCase({ config, keys: KEYS, name: 'todofy' });
entryCase({
  APP,
  config,
  assets: {
    directory: '../web/dist',
    binding: 'ASSETS',
    run_worker_first: true,
    not_found_handling: 'single-page-application',
  },
});

test("the hosts are the owner's first, then every hooks host", () => {
  const hooks = config.vars.TODOFY_HOOKS_HOSTS.split(',');
  assert.ok(hooks.length >= 1 && hooks.length <= 4);
  assert.equal(new Set(hooks).size, hooks.length);
  for (const host of hooks) assert.match(host, /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
  // The gateway matches the owner's host first: a shared name would make the hooks unreachable.
  assert.ok(!hooks.includes(HOST));
  assert.deepEqual(
    config.routes,
    [HOST, ...hooks].map((pattern) => ({ pattern, custom_domain: true })),
  );
});

test('it runs beside the core: one account, one date, one owner host, and the core object by its script', () => {
  assert.equal(config.account_id, core.account_id);
  assert.equal(config.compatibility_date, core.compatibility_date);
  assert.equal(config.vars.PUBLIC_HOST, core.vars.TODOFY_PUBLIC_HOST);
  assert.deepEqual(config.durable_objects, {
    bindings: [{ name: 'COORDINATOR', class_name: 'TodofyCore', script_name: core.name }],
  });
  assert.deepEqual(config.triggers, { crons: ['*/10 * * * *'] });
  // Its spans go nowhere until the account has our own trace store's destination.
  const traces = { enabled: false };
  assert.deepEqual(config.observability, { enabled: true, logs: { enabled: true, invocation_logs: false }, traces });
});

test('vars: only the static ones; nothing injected, personal or for development', () => {
  const { vars } = config;
  assert.deepEqual(Object.keys(vars).sort(), [
    'ACCESS_AGENT_TOKENS',
    'ACCESS_AUDIENCE',
    'ACCESS_ISSUER',
    'PUBLIC_HOST',
    'TASKS_PUBLIC_URL',
    'TODOFY_HOOKS_HOSTS',
  ]);
  assert.equal(vars.PUBLIC_HOST, HOST);
  assert.match(vars.ACCESS_ISSUER, /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/);
  assert.match(vars.ACCESS_AUDIENCE, /^(?!0{64})[0-9a-f]{64}$/);
  for (const { name } of INJECTED) assert.ok(!Object.hasOwn(vars, name), name);
  // The owner's addresses are Worker secrets.
  assert.ok(!values.includes('@'));
});

test("the test config repeats the gateway's shape and names no host of production", () => {
  const tested = read(fileURLToPath(new URL('wrangler.test.toml', APP)));
  for (const key of [
    'main',
    'compatibility_date',
    'assets',
    'durable_objects',
    'migrations',
    'triggers',
    'analytics_engine_datasets',
  ])
    assert.deepEqual(tested[key], config[key], key);
  for (const host of [tested.vars.PUBLIC_HOST, tested.vars.TODOFY_HOOKS_HOSTS])
    assert.match(host, /(?:^|\.)localhost$/);
});

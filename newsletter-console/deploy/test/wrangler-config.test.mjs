// Read the sole production config with the same pinned Wrangler that CI deploys; the cases every app checks the same
// way are tools/cloud-config/tests/wrangler-config-cases.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseToml } from '../../../tools/cf-guard/toml.mjs';
import {
  committedConfig,
  compatibilityDateCase,
  devSettingsCase,
  entryCase,
  observabilityCase,
  productionWorkerCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';
import { CONFIG, INJECTED, generateSecrets } from '../deploy-vars.mjs';
import {
  homeURLFromConfig,
  navigationFromConfig,
  validateHomeURL,
  validateNavigationURL,
} from '../public-navigation.mjs';

const { APP, config, values } = await committedConfig(import.meta.url, CONFIG);
const profile = parseToml(readFileSync(new URL('../config/cloud.toml', APP), 'utf8'));
const resources = parseToml(readFileSync(new URL('../config/resources.toml', APP), 'utf8'));

// The sole production Worker has one exact public host and sends all assets through authentication.
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'workers_dev',
  'preview_urls',
  'routes',
  'assets',
  'observability',
  'services',
  'vars',
];
productionWorkerCase({
  config,
  keys: KEYS,
  name: 'newsletter-console',
  host: `news.${profile.zone}`,
  account: resources.account_id,
});
entryCase({ APP, config });
// Explicit log lines only: an invocation log would record every request's URL.
observabilityCase(config);

test("node:buffer's isUtf8 (worker/src/upstream.ts) is the one thing of Node's the Worker needs", () => {
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat']);
});

test("the console stores nothing: Newsletter's SQLite database is the record", () => {
  // The one service binding is Home's read-only app switcher rows, written into the page.
  assert.deepEqual(config.services, [{ binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' }]);
  for (const key of [
    'durable_objects',
    'migrations',
    'triggers',
    'd1_databases',
    'r2_buckets',
    'kv_namespaces',
    'queues',
    'ai',
  ]) {
    assert.equal(config[key], undefined, key);
  }
});

test('public vars match the profile, and an activated AUD must be the recorded real identity', () => {
  const keys = [
    'ACCESS_AGENT_TOKENS',
    'ACCESS_ISSUER',
    'FLEET_URL',
    'HOME_URL',
    'MODEL_ROUTER_URL',
    'NEWSLETTER_ORIGIN',
    'PUBLIC_HOST',
  ];
  if (config.vars.ACCESS_AUDIENCE !== undefined) keys.push('ACCESS_AUDIENCE');
  assert.deepEqual(Object.keys(config.vars).sort(), keys.sort());
  assert.equal(config.vars.PUBLIC_HOST, `news.${profile.zone}`);
  assert.equal(config.vars.ACCESS_ISSUER, profile.access_issuer);
  assert.equal(config.vars.NEWSLETTER_ORIGIN, `https://${profile.vps.platform_services_host}`);
  assert.equal(config.vars.HOME_URL, `https://home.${profile.zone}/`);
  assert.equal(config.vars.FLEET_URL, `https://fleet.${profile.zone}/`);
  assert.equal(config.vars.MODEL_ROUTER_URL, `https://models.${profile.zone}/`);
  assert.equal(config.vars.ACCESS_AUDIENCE, resources.access_audiences['newsletter-console']);
  if (config.vars.ACCESS_AUDIENCE !== undefined) {
    assert.match(config.vars.ACCESS_AUDIENCE, /^[0-9a-f]{64}$/);
    assert.notEqual(config.vars.ACCESS_AUDIENCE, '0'.repeat(64));
  }
});

test('the navigation links are declared HTTPS origins, not UI source', () => {
  assert.equal(homeURLFromConfig(), config.vars.HOME_URL);
  assert.deepEqual(navigationFromConfig(), {
    HOME_URL: config.vars.HOME_URL,
    FLEET_URL: config.vars.FLEET_URL,
    MODEL_ROUTER_URL: config.vars.MODEL_ROUTER_URL,
  });
  assert.throws(() => validateNavigationURL('FLEET_URL', 'http://fleet.example.test/'), /Newsletter console FLEET_URL/);
  assert.equal(validateHomeURL('https://home.example.test/'), 'https://home.example.test/');
  for (const value of [
    undefined,
    '',
    'javascript:alert(1)',
    'http://home.example.test/',
    'https://127.0.0.1/',
    'https://user:secret@home.example.test/',
    'https://home.example.test/path',
    'https://home.example.test/?token=x',
  ]) {
    assert.throws(() => validateHomeURL(value), /Newsletter console HOME_URL/);
  }
});

const secrets = generateSecrets({
  NEWSLETTER_CONSOLE_ACCESS_OWNER: 'owner@example.com',
  NEWSLETTER_CONSOLE_ACCESS_OWNER_ALIASES: '',
  DEV_AUTH_BYPASS: 'true',
});

test('the secrets file holds the owner values only, and no development setting', () => {
  assert.deepEqual(Object.keys(secrets).sort(), ['ACCESS_OWNER', 'ACCESS_OWNER_ALIASES']);
});

// The login's own development setting is the shared one (packages/worker-kit owner-service); the app has none.
devSettingsCase({ APP, config, values, INJECTED, secrets, declared: [], source: 'worker/src/index.ts' });

compatibilityDateCase({ APP, config });

test('the workerd test runs the Worker with the production flags', () => {
  const harness = readFileSync(new URL('worker/test/runtime/harness.ts', APP), 'utf8');
  const flags = [...harness.matchAll(/compatibilityFlags:\s*(\[[^\]]*\])/g)].map(([, list]) => list);
  assert.deepEqual(flags, [JSON.stringify(config.compatibility_flags).replaceAll('"', "'")]);
});

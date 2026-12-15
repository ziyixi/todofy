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
  'workers_dev',
  'preview_urls',
  'routes',
  'assets',
  'durable_objects',
  'migrations',
  'observability',
  'services',
  'vars',
];
productionWorkerCase({
  config,
  keys: KEYS,
  name: 'fleet',
  host: profile.platform_hostname,
  account: resources.account_id,
});
entryCase({ APP, config });

test('Fleet owns only its SQLite observation object, with no scheduled or business-service bindings', () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'FLEET', class_name: 'FleetState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['FleetState'] }]);
  // The one service binding is Home's read-only app switcher rows, written into the page.
  assert.deepEqual(config.services, [{ binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' }]);
  for (const key of ['triggers', 'd1_databases', 'r2_buckets', 'kv_namespaces', 'queues', 'ai']) {
    assert.equal(config[key], undefined, key);
  }
});

test('public vars match the profile, and an activated AUD must be the recorded real identity', () => {
  const keys = ['ACCESS_ISSUER', 'HOME_URL', 'HOST_EPOCH', 'HOST_KEY', 'NEWSLETTER_URL', 'PUBLIC_HOST'];
  if (config.vars.ACCESS_AUDIENCE !== undefined) keys.push('ACCESS_AUDIENCE');
  assert.deepEqual(Object.keys(config.vars).sort(), keys.sort());
  assert.equal(config.vars.PUBLIC_HOST, profile.platform_hostname);
  assert.equal(config.vars.ACCESS_ISSUER, profile.access_issuer);
  assert.equal(config.vars.HOST_KEY, profile.vps.observer_node_key);
  assert.match(config.vars.HOST_EPOCH, /^[1-9][0-9]*$/);
  assert.equal(config.vars.ACCESS_AUDIENCE, resources.access_audiences.fleet);
  if (config.vars.ACCESS_AUDIENCE !== undefined) {
    assert.match(config.vars.ACCESS_AUDIENCE, /^[0-9a-f]{64}$/);
    assert.notEqual(config.vars.ACCESS_AUDIENCE, '0'.repeat(64));
  }
});

test('the navigation links are declared HTTPS origins, not UI source or observed host data', () => {
  assert.equal(config.vars.HOME_URL, `https://home.${profile.zone}/`);
  // The Newsletter console, where Newsletter's runs, issues and Notion backup are read (generated from the profile).
  assert.equal(config.vars.NEWSLETTER_URL, `https://news.${profile.zone}/`);
  assert.equal(homeURLFromConfig(), config.vars.HOME_URL);
  assert.deepEqual(navigationFromConfig(), {
    HOME_URL: config.vars.HOME_URL,
    NEWSLETTER_URL: config.vars.NEWSLETTER_URL,
  });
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
    assert.throws(() => validateHomeURL(value), /Fleet HOME_URL/);
    assert.throws(() => validateNavigationURL('NEWSLETTER_URL', value), /Fleet NEWSLETTER_URL/);
  }
});

const secrets = generateSecrets({
  FLEET_ACCESS_OWNER: 'owner@example.com',
  FLEET_ACCESS_OWNER_ALIASES: '',
  FLEET_REPORT_HMAC_KEY: 'a'.repeat(64),
  DEV_AUTH_BYPASS: 'true',
  DEV_NOW: 'synthetic',
});

test('the secrets file holds the owner values and the report keys, and no development setting', () => {
  assert.deepEqual(Object.keys(secrets).sort(), [
    'ACCESS_OWNER',
    'ACCESS_OWNER_ALIASES',
    'REPORT_HMAC_KEY',
    'REPORT_HMAC_KEY_PREVIOUS',
  ]);
});

devSettingsCase({ APP, config, values, INJECTED, secrets, declared: ['DEV_AUTH_BYPASS', 'DEV_NOW'] });

compatibilityDateCase({ APP, config });

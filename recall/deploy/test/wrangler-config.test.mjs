// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "recall" needs, nothing personal or injected, its one Custom Domain, one
// SQLite Durable Object and one private R2 bucket, no cron, D1, KV, queue or AI, and one service binding: Home's
// read-only app switcher rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, INJECTED, OWNER_ONLY_SECRETS } from '../deploy-vars.mjs';
import {
  committedConfig,
  compatibilityDateCase,
  devConfigCase,
  entryCase,
  observabilityCase,
  productionWorkerCase,
  varsCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, read, config, values } = await committedConfig(import.meta.url, CONFIG);
const HOST = 'recall.ziyixi.science';

// Every key the Worker "recall" uses; a new one must be added here on purpose (and checked below).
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
  'r2_buckets',
  'services',
  'vars',
];

productionWorkerCase({ config, keys: KEYS, name: 'recall', host: HOST });
observabilityCase(config);
// Every request reaches the Worker first (the machine tokens, Access, private headers).
entryCase({ APP, config });

test("one SQLite Durable Object, RecallState, one private R2 bucket and Home's switcher rows; no D1, KV, queue, AI or browser", () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'RECALL', class_name: 'RecallState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['RecallState'] }]);
  assert.deepEqual(config.r2_buckets, [{ binding: 'STORE', bucket_name: 'recall-store' }]);
  // The one service binding is Home's read-only app switcher rows, written into the page.
  assert.deepEqual(config.services, [{ binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' }]);
  for (const key of ['d1_databases', 'kv_namespaces', 'queues', 'ai', 'browser'])
    assert.equal(config[key], undefined, key);
});

test('no secret is declared required: the machine tokens live in RecallState, and a deploy keeps any digest put by hand', () => {
  assert.equal(config.secrets, undefined);
  for (const name of OWNER_ONLY_SECRETS) assert.ok(!values.includes(name), name);
});

varsCase({
  config,
  values,
  INJECTED,
  host: HOST,
  names: ['ACCESS_AGENT_TOKENS', 'ACCESS_AUDIENCE', 'ACCESS_ISSUER', 'PUBLIC_HOST'],
});

devConfigCase({ APP, read, config, absent: ['routes', 'account_id'] });
compatibilityDateCase({ APP, config });

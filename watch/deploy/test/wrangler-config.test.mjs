// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "watch" needs, nothing personal or injected, since W2 (the first deploy)
// its one Custom Domain and the Access application's AUD. One SQLite Durable Object, one private evidence bucket and Browser Run; no cron, D1 or KV.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, INJECTED } from '../deploy-vars.mjs';
import {
  committedConfig,
  compatibilityDateCase,
  entryCase,
  observabilityCase,
  productionWorkerCase,
  varsCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, config, values } = await committedConfig(import.meta.url, CONFIG);
const HOST = 'watch.ziyixi.science';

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
  'rules',
  'observability',
  'assets',
  'durable_objects',
  'migrations',
  'r2_buckets',
  'browser',
  'services',
  'vars',
];

productionWorkerCase({ config, keys: KEYS, name: 'watch', host: HOST });
observabilityCase(config);
// Every request reaches the Worker first (Access, private headers), and /new falls back to the page.
entryCase({ APP, config });

test('text files are modules: the program for a rendered page is one', () => {
  assert.deepEqual(config.rules, [{ type: 'Text', globs: ['**/*.txt'], fallthrough: false }]);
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

// W2: the AUD of the Access application "watch" (infra/README.md "Adding an app" step 4), never the placeholder.
varsCase({ config, values, INJECTED, host: HOST, names: ['ACCESS_AUDIENCE', 'ACCESS_ISSUER', 'PUBLIC_HOST'] });

compatibilityDateCase({ APP, config });
